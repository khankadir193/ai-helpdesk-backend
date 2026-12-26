/**
 * Regression tests for confirmed audit bugs:
 *  1. GET /api/v1/dashboard must strip internal tags and assigned_agent for CUSTOMER users.
 *  2. Internal notes (is_internal = true) must not count toward avg first response time
 *     in Reports or Team performance.
 *  3. Invalid custom date_range `from`/`to` query params on GET /api/v1/tickets must
 *     return 400 (not 500 RangeError).
 */

import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import bcrypt from "bcrypt";
import app from "../app.js";
import database from "../config/database.js";
import { closeTestResources, csrfFetch, resetRbacMatrixDefaults } from "./helpers/testDb.js";

let server;
let baseUrl;

const RUN_ID = `QA-${Date.now()}`;
const PW = "TestPass123!";

let admin;
let agent;
let customer;
let adminCookie;
let customerCookie;
let categoryId;
let ticketId;

async function login(email) {
  const res = await csrfFetch(`${baseUrl}/api/v1/auth/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ email, password: PW }),
  });
  assert.equal(res.status, 200, `Login failed for ${email}`);
  const cookie = res.headers.get("set-cookie");
  assert.ok(cookie, `No cookie for ${email}`);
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
  return { status: res.status, text, json };
}

before(async () => {
  await resetRbacMatrixDefaults();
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
  agent = await insertUser(`${RUN_ID} Agent`, `${RUN_ID.toLowerCase()}-agent@test.local`, "AGENT");
  customer = await insertUser(`${RUN_ID} Customer`, `${RUN_ID.toLowerCase()}-cust@test.local`, "CUSTOMER");

  const { rows: catRows } = await database.query(
    `INSERT INTO categories (name, is_active)
     VALUES ($1, TRUE)
     RETURNING id::text AS id`,
    [`${RUN_ID} Cat`],
  );
  categoryId = catRows[0].id;

  const { rows: tRows } = await database.query(
    `INSERT INTO tickets (
       title, description, customer_id, created_by, assigned_agent_id,
       category_id, priority, status, tags
     )
     VALUES ($1, $2, $3, $3, $4, $5, 'HIGH', 'OPEN', $6)
     RETURNING id::text AS id`,
    [`${RUN_ID} Dashboard Leak Check`, "Test ticket", customer.id, agent.id, categoryId, ["internal-tag"]],
  );
  ticketId = tRows[0].id;

  // Insert an internal note 1 minute after creation — must NOT count as first response
  await database.query(
    `INSERT INTO ticket_comments (ticket_id, author_id, message, is_internal, created_at)
     VALUES ($1, $2, 'Internal note only', TRUE, NOW() + INTERVAL '1 minute')`,
    [ticketId, agent.id],
  );

  await new Promise((resolve) => {
    server = app.listen(0, "127.0.0.1", () => {
      baseUrl = `http://127.0.0.1:${server.address().port}`;
      resolve();
    });
  });

  adminCookie = await login(admin.email);
  customerCookie = await login(customer.email);
});

after(async () => {
  await resetRbacMatrixDefaults();
  if (ticketId) {
    await database.query("DELETE FROM ticket_comments WHERE ticket_id = $1", [ticketId]);
    await database.query("DELETE FROM ticket_history WHERE ticket_id = $1", [ticketId]);
    await database.query("DELETE FROM tickets WHERE id = $1", [ticketId]);
  }
  const userIds = [admin?.id, agent?.id, customer?.id].filter(Boolean);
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

test("Dashboard recent_tickets strips tags and assigned_agent for CUSTOMER users", async () => {
  const res = await api("/api/v1/dashboard", { cookie: customerCookie });
  assert.equal(res.status, 200);
  const recent = res.json?.data?.dashboard?.recent_tickets || [];
  const t = recent.find((item) => item.id === ticketId);
  assert.ok(t, "Customer's ticket should appear in dashboard recent_tickets");
  assert.deepEqual(t.tags, []);
  assert.equal(t.assigned_agent_id, null);
  assert.equal(t.assigned_agent, null);
});

test("Reports and Team performance exclude internal notes from first response time", async () => {
  const reportsRes = await api(`/api/v1/reports/analytics?agent_id=${agent.id}`, { cookie: adminCookie });
  assert.equal(reportsRes.status, 200);
  const avgFr = reportsRes.json?.data?.analytics?.kpis?.avg_first_response_hours;
  assert.equal(avgFr, null, "Internal note must not count as first response in Reports");

  const teamRes = await api("/api/v1/team/performance", { cookie: adminCookie });
  assert.equal(teamRes.status, 200);
  const agents = teamRes.json?.data?.agents || [];
  const qaAgent = agents.find((a) => a.id === agent.id);
  if (qaAgent) {
    assert.equal(qaAgent.avg_first_response_hours, null, "Internal note must not count as first response in Team performance");
  }
});

test("Invalid custom date_range from/to returns 400 instead of 500", async () => {
  const badFrom = await api("/api/v1/tickets?date_range=custom&from=not-a-date", { cookie: adminCookie });
  assert.equal(badFrom.status, 400);

  const badTo = await api("/api/v1/tickets?date_range=custom&to=invalid-date", { cookie: adminCookie });
  assert.equal(badTo.status, 400);
});

test("KB Draft-only permission cannot publish on create, delete published, or change published visibility", async () => {
  const patchRes = await api("/api/v1/team/roles", {
    method: "PATCH",
    cookie: adminCookie,
    body: {
      permissions: [{ id: "publish_kb", agent_value: "Draft only" }],
    },
  });
  assert.equal(patchRes.status, 200);

  const agentCookie = await login(agent.email);

  const { rows: catRows } = await database.query(
    `INSERT INTO kb_categories (name, slug, is_active, display_order)
     VALUES ($1, $2, TRUE, 999)
     RETURNING id`,
    [`${RUN_ID} KB Cat`, `${RUN_ID.toLowerCase()}-kb-cat`],
  );
  const kbCatId = catRows[0].id;

  const { rows: artRows } = await database.query(
    `INSERT INTO kb_articles (
       article_id, title, slug, summary, content, category_id, author_id,
       status, visibility, tags, published_version, draft_version, has_draft_revision
     ) VALUES ($1, $2, $3, 'Summary', 'Body', $4, $5, 'PUBLISHED', 'INTERNAL', '{}', 1, 1, false)
     RETURNING id::text AS id`,
    [`KB-99${Date.now() % 10000}`, `${RUN_ID} Published`, `${RUN_ID.toLowerCase()}-pub`, kbCatId, admin.id],
  );
  const pubArticleId = artRows[0].id;

  try {
    const createPub = await api("/api/v1/kb/articles", {
      method: "POST",
      cookie: agentCookie,
      body: {
        title: `${RUN_ID} Bypass Publish`,
        summary: "Test",
        content: "Body",
        category_id: kbCatId,
        status: "PUBLISHED",
      },
    });
    assert.equal(createPub.status, 403, "Draft-only must not publish via POST /kb/articles");

    const changeVis = await api(`/api/v1/kb/articles/${pubArticleId}`, {
      method: "PATCH",
      cookie: agentCookie,
      body: { visibility: "PUBLIC" },
    });
    assert.equal(changeVis.status, 403, "Draft-only must not flip published article visibility");

    const delPub = await api(`/api/v1/kb/articles/${pubArticleId}`, {
      method: "DELETE",
      cookie: agentCookie,
    });
    assert.equal(delPub.status, 403, "Draft-only must not delete published article");
  } finally {
    await database.query("DELETE FROM kb_articles WHERE id = $1", [pubArticleId]);
    await database.query("DELETE FROM kb_categories WHERE id = $1", [kbCatId]);
    await resetRbacMatrixDefaults();
  }
});

test("Password change revokes other active sessions while keeping the current session", async () => {
  const newPw = "UpdatedPass456!";
  const cookie1 = await login(agent.email);
  const cookie2 = await login(agent.email);

  const changeRes = await api("/api/v1/settings/profile/password", {
    method: "POST",
    cookie: cookie1,
    body: {
      currentPassword: PW,
      newPassword: newPw,
      confirmPassword: newPw,
    },
  });
  assert.equal(changeRes.status, 200);

  const me1 = await api("/api/v1/auth/me", { cookie: cookie1 });
  assert.equal(me1.status, 200, "Current session should remain valid");

  const me2 = await api("/api/v1/auth/me", { cookie: cookie2 });
  assert.equal(me2.status, 401, "Other session must be revoked after password change");

  // Restore original password hash for cleanup consistency
  const origHash = await bcrypt.hash(PW, 4);
  await database.query("UPDATE users SET password_hash = $1 WHERE id = $2", [origHash, agent.id]);
});

test("Unassigned tab count reconciles with list results for CUSTOMER", async () => {
  const listRes = await api("/api/v1/tickets?tab=unassigned", { cookie: customerCookie });
  assert.equal(listRes.status, 200);
  const count = listRes.json?.data?.counts?.unassigned ?? 0;
  const totalItems = listRes.json?.data?.pagination?.total_items ?? 0;
  assert.equal(count, totalItems, "counts.unassigned must match total_items for tab=unassigned");
});

test("bulkDeleteTickets returns actual deleted row count when IDs do not exist", async () => {
  const res = await api("/api/v1/tickets/bulk/delete", {
    method: "POST",
    cookie: adminCookie,
    body: { ticket_ids: [999999991, 999999992] },
  });
  assert.equal(res.status, 200);
  assert.equal(res.json?.data?.deleted_count, 0, "Non-existent IDs must report deleted_count = 0");
});
