/**
 * Integration tests for ticket creator visibility rule:
 * - While a role has `create_tickets` granted, users of that role can SEE
 *   tickets where `created_by = user.id` across list, counts, search, details,
 *   comments (GET), export, and dashboard — even when not assigned to them.
 * - Action permissions (reply, internal notes, status, assignment, history, AI)
 *   still follow their own saved scopes.
 * - Revoking `create_tickets` immediately removes the extra "created by me"
 *   visibility (keeping assigned/own/all access) and makes POST /tickets return 403.
 */

import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import app from "../app.js";
import database from "../config/database.js";
import permissions from "../utils/permissions.js";
import { closeTestResources, csrfFetch, resetRbacMatrixDefaults } from "./helpers/testDb.js";

let server;
let baseUrl;

const RUN_ID = `QA-${Date.now()}`;
const PW = "TestPass123!";

let admin;
let agent1;
let agent2;
let customer1;
let adminCookie;
let agent1Cookie;
let agent2Cookie;
let customer1Cookie;
let categoryId;

const createdTicketIds = [];

async function login(email) {
  const res = await csrfFetch(`${baseUrl}/api/v1/auth/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ email, password: PW }),
  });
  assert.equal(res.status, 200, `Login failed for ${email}`);
  const cookie = res.headers.get("set-cookie");
  assert.ok(cookie, `No cookie returned for ${email}`);
  return cookie.split(";")[0];
}

async function api(path, { method = "GET", cookie, body } = {}) {
  const headers = {};
  if (cookie) headers.Cookie = cookie;
  if (body !== undefined) headers["Content-Type"] = "application/json";
  const res = await csrfFetch(`${baseUrl}${path}`, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = null;
  }
  return { status: res.status, text, json, headers: res.headers };
}

async function setMatrixCell(permissionId, agentValue) {
  await database.query(
    "UPDATE team_role_permissions SET agent_value = $1 WHERE permission_id = $2",
    [agentValue, permissionId],
  );
  permissions.invalidateCache();
}

before(async () => {
  await resetRbacMatrixDefaults();

  // Ensure deterministic routing (manual triage = unassigned by default)
  await database.query(
    "UPDATE team_settings SET assignment_method = 'MANUAL_TRIAGE', fallback_action = 'UNASSIGNED_QUEUE'",
  );

  // Create test users with unique QA emails
  const bcrypt = (await import("bcrypt")).default;
  const hash = await bcrypt.hash(PW, 4);

  const insertUser = async (name, email, role) => {
    const { rows } = await database.query(
      `INSERT INTO users (name, email, password_hash, role, is_active)
       VALUES ($1, $2, $3, $4, TRUE)
       RETURNING id::text AS id, name, email, role`,
      [name, email, hash, role],
    );
    return rows[0];
  };

  admin = await insertUser(`${RUN_ID} Admin`, `${RUN_ID.toLowerCase()}-admin@test.local`, "ADMIN");
  agent1 = await insertUser(`${RUN_ID} Agent1`, `${RUN_ID.toLowerCase()}-agent1@test.local`, "AGENT");
  agent2 = await insertUser(`${RUN_ID} Agent2`, `${RUN_ID.toLowerCase()}-agent2@test.local`, "AGENT");
  customer1 = await insertUser(`${RUN_ID} Customer1`, `${RUN_ID.toLowerCase()}-cust1@test.local`, "CUSTOMER");

  const { rows: catRows } = await database.query(
    `INSERT INTO categories (name, is_active)
     VALUES ($1, TRUE)
     RETURNING id::text AS id`,
    [`${RUN_ID} Category`],
  );
  categoryId = catRows[0].id;

  await new Promise((resolve) => {
    server = app.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      baseUrl = `http://127.0.0.1:${port}`;
      resolve();
    });
  });

  adminCookie = await login(admin.email);
  agent1Cookie = await login(agent1.email);
  agent2Cookie = await login(agent2.email);
  customer1Cookie = await login(customer1.email);
});

after(async () => {
  await resetRbacMatrixDefaults();
  if (createdTicketIds.length > 0) {
    await database.query("DELETE FROM ai_suggestions WHERE ticket_id = ANY($1::bigint[])", [createdTicketIds]);
    await database.query("DELETE FROM ticket_comments WHERE ticket_id = ANY($1::bigint[])", [createdTicketIds]);
    await database.query("DELETE FROM ticket_history WHERE ticket_id = ANY($1::bigint[])", [createdTicketIds]);
    await database.query("DELETE FROM notifications WHERE ticket_id = ANY($1::bigint[])", [createdTicketIds]);
    await database.query("DELETE FROM tickets WHERE id = ANY($1::bigint[])", [createdTicketIds]);
  }
  const userIds = [admin?.id, agent1?.id, agent2?.id, customer1?.id].filter(Boolean);
  if (userIds.length > 0) {
    await database.query("DELETE FROM users WHERE id = ANY($1::bigint[])", [userIds]);
  }
  if (categoryId) {
    await database.query("DELETE FROM categories WHERE id = $1", [categoryId]);
  }
  if (server) {
    await new Promise((resolve) => server.close(resolve));
  }
  await closeTestResources();
});

test("Agent with create_tickets=Allowed and view_tickets=Assigned sees created-but-unassigned ticket everywhere, while actions stay scoped", async () => {
  await setMatrixCell("create_tickets", "Allowed");
  await setMatrixCell("view_tickets", "Assigned tickets");
  await setMatrixCell("reply_tickets", "Assigned tickets");
  await setMatrixCell("update_status", "Assigned tickets");
  await setMatrixCell("ticket_history", "Assigned tickets");
  await setMatrixCell("ai_tools", "Assigned tickets");

  const title = `${RUN_ID} Unassigned Created By Agent1`;
  const createRes = await api("/api/v1/tickets", {
    method: "POST",
    cookie: agent1Cookie,
    body: {
      title,
      description: "Agent1 created this unassigned ticket for Customer1",
      customer_id: customer1.id,
      category_id: categoryId,
      priority: "HIGH",
    },
  });
  assert.equal(createRes.status, 201);
  const ticket = createRes.json?.data?.ticket;
  assert.ok(ticket?.id);
  createdTicketIds.push(ticket.id);
  assert.equal(ticket.created_by, agent1.id);
  assert.equal(ticket.customer_id, customer1.id);
  assert.equal(ticket.assigned_agent_id, null);

  // 1. Details: Agent1 (creator) can view; Customer1 (linked customer) can view; Admin (All) can view; Agent2 cannot
  const detailAgent1 = await api(`/api/v1/tickets/${ticket.id}`, { cookie: agent1Cookie });
  assert.equal(detailAgent1.status, 200);
  assert.equal(detailAgent1.json?.data?.ticket?.created_by, agent1.id);

  const detailCustomer = await api(`/api/v1/tickets/${ticket.id}`, { cookie: customer1Cookie });
  assert.equal(detailCustomer.status, 200);

  const detailAdmin = await api(`/api/v1/tickets/${ticket.id}`, { cookie: adminCookie });
  assert.equal(detailAdmin.status, 200);

  const detailAgent2 = await api(`/api/v1/tickets/${ticket.id}`, { cookie: agent2Cookie });
  assert.equal(detailAgent2.status, 403);

  // 2. List & tab counts (Agent1)
  const listAll = await api(`/api/v1/tickets?q=${encodeURIComponent(RUN_ID)}`, { cookie: agent1Cookie });
  assert.equal(listAll.status, 200);
  assert.ok(listAll.json.data.tickets.some((t) => t.id === ticket.id), "Ticket must appear in Agent1 list");
  assert.ok(listAll.json.data.counts.all >= 1);
  assert.ok(listAll.json.data.counts.mine >= 1);

  const listMine = await api(`/api/v1/tickets?tab=mine&q=${encodeURIComponent(RUN_ID)}`, { cookie: agent1Cookie });
  assert.equal(listMine.status, 200);
  assert.ok(listMine.json.data.tickets.some((t) => t.id === ticket.id), "Ticket must appear in Agent1 mine tab");

  // Agent2 list must NOT include it
  const listAgent2 = await api(`/api/v1/tickets?q=${encodeURIComponent(RUN_ID)}`, { cookie: agent2Cookie });
  assert.equal(listAgent2.status, 200);
  assert.equal(listAgent2.json.data.tickets.some((t) => t.id === ticket.id), false);

  // 3. Global search (Ctrl/Cmd+K)
  const searchAgent1 = await api(`/api/v1/search?q=${encodeURIComponent(title)}`, { cookie: agent1Cookie });
  assert.equal(searchAgent1.status, 200);
  assert.ok(searchAgent1.json.data.groups.tickets.some((t) => t.id === ticket.id));

  const searchAgent2 = await api(`/api/v1/search?q=${encodeURIComponent(title)}`, { cookie: agent2Cookie });
  assert.equal(searchAgent2.status, 200);
  assert.equal(searchAgent2.json.data.groups.tickets.some((t) => t.id === ticket.id), false);

  // 4. Dashboard KPIs & recent tickets
  const dashAgent1 = await api("/api/v1/dashboard", { cookie: agent1Cookie });
  assert.equal(dashAgent1.status, 200);
  assert.ok(dashAgent1.json.data.dashboard.total_tickets >= 1);
  assert.ok(dashAgent1.json.data.dashboard.recent_tickets.some((t) => t.id === ticket.id));

  // 5. CSV export includes created-by-me ticket
  const exportRes = await api(`/api/v1/tickets/export?q=${encodeURIComponent(RUN_ID)}`, { cookie: agent1Cookie });
  assert.equal(exportRes.status, 200);
  assert.ok(exportRes.text.includes(`TCK-${ticket.id}`), "CSV export must include created-by-me ticket");

  // 6. Comments GET allowed for creator, but POST reply / PATCH status / GET history stay 403 (visibility != action)
  const commentsGet = await api(`/api/v1/tickets/${ticket.id}/comments`, { cookie: agent1Cookie });
  assert.equal(commentsGet.status, 200);

  const replyPost = await api(`/api/v1/tickets/${ticket.id}/comments`, {
    method: "POST",
    cookie: agent1Cookie,
    body: { message: "Should be blocked", is_internal: false },
  });
  assert.equal(replyPost.status, 403);

  const statusPatch = await api(`/api/v1/tickets/${ticket.id}/status`, {
    method: "PATCH",
    cookie: agent1Cookie,
    body: { status: "IN_PROGRESS" },
  });
  assert.equal(statusPatch.status, 403);

  const historyGet = await api(`/api/v1/tickets/${ticket.id}/history`, { cookie: agent1Cookie });
  assert.equal(historyGet.status, 403);

  // 7. Admin assigns the ticket to Agent1 -> now Agent1 keeps seeing it even if create_tickets is revoked later
  const titleAssigned = `${RUN_ID} Assigned To Agent1`;
  const createAssigned = await api("/api/v1/tickets", {
    method: "POST",
    cookie: agent1Cookie,
    body: {
      title: titleAssigned,
      description: "Will be assigned to Agent1",
      customer_id: customer1.id,
      category_id: categoryId,
    },
  });
  assert.equal(createAssigned.status, 201);
  const assignedTicketId = createAssigned.json.data.ticket.id;
  createdTicketIds.push(assignedTicketId);

  const assignRes = await api(`/api/v1/tickets/${assignedTicketId}/assignment`, {
    method: "PATCH",
    cookie: adminCookie,
    body: { assigned_agent_id: agent1.id },
  });
  assert.equal(assignRes.status, 200);

  // 8. REVOKE create_tickets for Agent (no re-login!)
  await setMatrixCell("create_tickets", "Not allowed");

  // POST /tickets returns 403 immediately
  const createBlocked = await api("/api/v1/tickets", {
    method: "POST",
    cookie: agent1Cookie,
    body: {
      title: `${RUN_ID} Should Fail`,
      description: "Blocked after revoke",
      customer_id: customer1.id,
      category_id: categoryId,
    },
  });
  assert.equal(createBlocked.status, 403);

  // Unassigned ticket created by Agent1 is NO LONGER visible to Agent1
  const detailAfterRevoke = await api(`/api/v1/tickets/${ticket.id}`, { cookie: agent1Cookie });
  assert.equal(detailAfterRevoke.status, 403);

  const listAfterRevoke = await api(`/api/v1/tickets?q=${encodeURIComponent(RUN_ID)}`, { cookie: agent1Cookie });
  assert.equal(listAfterRevoke.status, 200);
  assert.equal(listAfterRevoke.json.data.tickets.some((t) => t.id === ticket.id), false);
  assert.equal(listAfterRevoke.json.data.tickets.some((t) => t.id === assignedTicketId), true);

  const searchAfterRevoke = await api(`/api/v1/search?q=${encodeURIComponent(title)}`, { cookie: agent1Cookie });
  assert.equal(searchAfterRevoke.status, 200);
  assert.equal(searchAfterRevoke.json.data.groups.tickets.some((t) => t.id === ticket.id), false);

  const dashAfterRevoke = await api("/api/v1/dashboard", { cookie: agent1Cookie });
  assert.equal(dashAfterRevoke.status, 200);
  assert.equal(dashAfterRevoke.json.data.dashboard.recent_tickets.some((t) => t.id === ticket.id), false);

  // Linked Customer and Admin STILL see the unassigned ticket
  assert.equal((await api(`/api/v1/tickets/${ticket.id}`, { cookie: customer1Cookie })).status, 200);
  assert.equal((await api(`/api/v1/tickets/${ticket.id}`, { cookie: adminCookie })).status, 200);
});
