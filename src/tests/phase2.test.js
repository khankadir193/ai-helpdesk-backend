import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import bcrypt from "bcrypt";
import app from "../app.js";
import database from "../config/database.js";
import aiProvider from "../modules/ai/ai.provider.js";
import aiService from "../modules/ai/ai.service.js";
import kbService from "../modules/kb/kb.service.js";
import { generateTotpCode } from "../utils/totp.js";
import { closeTestResources, csrfFetch, resetRbacMatrixDefaults } from "./helpers/testDb.js";

let server;
let baseUrl;

let adminUser;
let agent1User;
let agent2User;
let customer1User;
let customer2User;

let adminCookie;
let agent1Cookie;
let agent2Cookie;
let customer1Cookie;
let customer2Cookie;

async function loginWithAgent(email, password, userAgent = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/126.0.0.0") {
  const res = await csrfFetch(`${baseUrl}/api/v1/auth/login`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "User-Agent": userAgent,
    },
    body: JSON.stringify({ email, password }),
  });
  const body = await res.json().catch(() => null);
  const setCookie = res.headers.get("set-cookie");
  return {
    status: res.status,
    cookie: setCookie ? setCookie.split(";")[0] : null,
    body,
  };
}

async function req(path, { method = "GET", cookie, headers = {}, body } = {}) {
  const reqHeaders = { ...headers };
  if (cookie) reqHeaders.Cookie = cookie;
  if (body !== undefined && !reqHeaders["Content-Type"]) {
    reqHeaders["Content-Type"] = "application/json";
  }
  const res = await csrfFetch(`${baseUrl}/api/v1${path}`, {
    method,
    headers: reqHeaders,
    body: body !== undefined ? (typeof body === "string" ? body : JSON.stringify(body)) : undefined,
  });
  const data = await res.json().catch(() => null);
  return { status: res.status, headers: res.headers, data };
}

before(async () => {
  await resetRbacMatrixDefaults();

  server = app.listen(0);
  await new Promise((resolve, reject) => {
    server.once("listening", resolve);
    server.once("error", reject);
  });
  baseUrl = `http://127.0.0.1:${server.address().port}`;

  const ts = Date.now();
  const hash = await bcrypt.hash("TestPass1!", 10);

  const insertUser = async (name, email, role, isAvailable = true) => {
    const { rows } = await database.query(
      `INSERT INTO users (name, email, password_hash, role, is_active, is_available)
       VALUES ($1, $2, $3, $4, true, $5)
       RETURNING id, name, email, role`,
      [name, email, hash, role, isAvailable],
    );
    await database.query(
      "INSERT INTO user_profiles (user_id, two_factor_enabled) VALUES ($1, false) ON CONFLICT (user_id) DO NOTHING",
      [rows[0].id],
    );
    return rows[0];
  };

  adminUser = await insertUser(`P2Admin_${ts}`, `p2admin_${ts}@example.com`, "ADMIN");
  agent1User = await insertUser(`P2Agent1_${ts}`, `p2agent1_${ts}@example.com`, "AGENT");
  agent2User = await insertUser(`P2Agent2_${ts}`, `p2agent2_${ts}@example.com`, "AGENT");
  customer1User = await insertUser(`P2Cust1_${ts}`, `p2cust1_${ts}@example.com`, "CUSTOMER");
  customer2User = await insertUser(`P2Cust2_${ts}`, `p2cust2_${ts}@example.com`, "CUSTOMER");

  adminCookie = (await loginWithAgent(adminUser.email, "TestPass1!")).cookie;
  agent1Cookie = (await loginWithAgent(agent1User.email, "TestPass1!")).cookie;
  agent2Cookie = (await loginWithAgent(agent2User.email, "TestPass1!")).cookie;
  customer1Cookie = (await loginWithAgent(customer1User.email, "TestPass1!")).cookie;
  customer2Cookie = (await loginWithAgent(customer2User.email, "TestPass1!")).cookie;
});

after(async () => {
  try {
    await database.query(
      `UPDATE ai_settings
       SET ai_enabled = true, redact_sensitive = true, default_tone = 'FRIENDLY_PROFESSIONAL', draft_mode = 'ON_REQUEST'`,
    );
    await database.query(
      `UPDATE team_settings
       SET default_team = 'Customer Support', default_priority = 'MEDIUM',
           assignment_method = 'MANUAL_TRIAGE', fallback_action = 'UNASSIGNED_QUEUE',
           route_available_only = true, last_assigned_user_id = NULL`,
    );
    await database.query("UPDATE users SET is_available = true WHERE role IN ('AGENT', 'ADMIN')");
    await database.query("DELETE FROM ticket_ratings");
    await resetRbacMatrixDefaults();
  } finally {
    await closeTestResources(server);
  }
});

// ---------------------------------------------------------------------------
// Item 7: Invitations, hashed tokens, Resend rotation & SMTP reporting
// ---------------------------------------------------------------------------

test("Item 7: mailer reports failed delivery honestly when MAIL_TRANSPORT != console and SMTP unconfigured", async () => {
  const prevTransport = process.env.MAIL_TRANSPORT;
  const prevHost = process.env.SMTP_HOST;
  process.env.MAIL_TRANSPORT = "smtp";
  delete process.env.SMTP_HOST;

  const email = `smtp.fail.${Date.now()}@example.com`;
  try {
    const res = await req("/team/invitations", {
      method: "POST",
      cookie: adminCookie,
      body: { email, role: "AGENT", team: "Customer Support" },
    });
    assert.equal(res.status, 201);
    assert.equal(res.data.data.invitation.email_delivery.sent, false);
    assert.equal(res.data.data.invitation.email_delivery.mode, "smtp");
    assert.ok(res.data.data.invitation.email_delivery.error);
  } finally {
    if (prevTransport === undefined) delete process.env.MAIL_TRANSPORT;
    else process.env.MAIL_TRANSPORT = prevTransport;
    if (prevHost !== undefined) process.env.SMTP_HOST = prevHost;
  }
});

test("Item 7: invitation tokens are hashed, rotated on resend, enforce expiry/revoked/single-use and invited role", async () => {
  const email = `invited.agent.${Date.now()}@example.com`;

  // Capture raw token from console output during MAIL_TRANSPORT=console
  const prevTransport = process.env.MAIL_TRANSPORT;
  process.env.MAIL_TRANSPORT = "console";
  const logs = [];
  const origLog = console.log;
  console.log = (...args) => {
    logs.push(args.join(" "));
  };

  let invitationId;
  let firstToken;
  let secondToken;

  try {
    const createRes = await req("/team/invitations", {
      method: "POST",
      cookie: adminCookie,
      body: { email, role: "AGENT", team: "Technical Support" },
    });
    assert.equal(createRes.status, 201);
    invitationId = createRes.data.data.invitation.id;
    assert.equal(createRes.data.data.invitation.email_delivery.sent, true);

    const match1 = logs.join("\n").match(/token=([a-f0-9]+)/i);
    assert.ok(match1, "Invitation email link must contain raw hex token");
    firstToken = match1[1];

    // DB stores hash, not raw token
    const { rows: dbRows } = await database.query(
      "SELECT token, token_hash FROM team_invitations WHERE id = $1",
      [invitationId],
    );
    assert.notEqual(dbRows[0].token, firstToken);
    assert.equal(dbRows[0].token_hash.length, 64);

    // Resend rotates token and invalidates first token
    logs.length = 0;
    const resendRes = await req(`/team/invitations/${invitationId}/resend`, {
      method: "POST",
      cookie: adminCookie,
      body: {},
    });
    assert.equal(resendRes.status, 200);
    const match2 = logs.join("\n").match(/token=([a-f0-9]+)/i);
    assert.ok(match2);
    secondToken = match2[1];
    assert.notEqual(secondToken, firstToken);
  } finally {
    console.log = origLog;
    if (prevTransport === undefined) delete process.env.MAIL_TRANSPORT;
    else process.env.MAIL_TRANSPORT = prevTransport;
  }

  // First token no longer validates after resend
  const oldValRes = await req(`/team/invitations/validate?token=${firstToken}`);
  assert.equal(oldValRes.status, 200);
  assert.equal(oldValRes.data.data.valid, false);
  assert.equal(oldValRes.data.data.state, "invalid");

  // Second token validates cleanly
  const newValRes = await req(`/team/invitations/validate?token=${secondToken}`);
  assert.equal(newValRes.status, 200);
  assert.equal(newValRes.data.data.valid, true);
  assert.equal(newValRes.data.data.invitation.email, email);
  assert.equal(newValRes.data.data.invitation.role, "AGENT");

  // Forged role injection on /accept is rejected (422)
  const forgedRes = await req("/team/invitations/accept", {
    method: "POST",
    body: {
      token: secondToken,
      name: "Forged Admin",
      password: "StrongPassword1!",
      role: "ADMIN",
    },
  });
  assert.equal(forgedRes.status, 422);

  // Accept cleanly creates user with invited role (AGENT) and signs in
  const acceptRes = await req("/team/invitations/accept", {
    method: "POST",
    body: {
      token: secondToken,
      name: "Invited Agent User",
      password: "StrongPassword1!",
    },
  });
  assert.equal(acceptRes.status, 201);
  assert.equal(acceptRes.data.data.user.role, "AGENT");
  assert.equal(acceptRes.data.data.user.email, email);
  const invitedCookie = acceptRes.headers.get("set-cookie")?.split(";")[0];
  assert.ok(invitedCookie);

  const meRes = await req("/auth/me", { cookie: invitedCookie });
  assert.equal(meRes.status, 200);
  assert.equal(meRes.data.data.user.role, "AGENT");

  // Single-use: validate shows used, replay accept fails 409
  const usedVal = await req(`/team/invitations/validate?token=${secondToken}`);
  assert.equal(usedVal.data.data.valid, false);
  assert.equal(usedVal.data.data.state, "used");

  const replayRes = await req("/team/invitations/accept", {
    method: "POST",
    body: { token: secondToken, name: "Replay", password: "StrongPassword1!" },
  });
  assert.equal(replayRes.status, 409);

  // Expired and revoked invitation states
  const { rawToken: expRaw, tokenHash: expHash } = await import("node:crypto").then((c) => {
    const raw = c.randomBytes(32).toString("hex");
    return { rawToken: raw, tokenHash: c.createHash("sha256").update(raw).digest("hex") };
  });
  await database.query(
    `INSERT INTO team_invitations (email, role, team, invited_by, status, token, token_hash, expires_at)
     VALUES ($1, 'AGENT', 'Support', $2, 'PENDING', $3, $4, now() - interval '1 hour')`,
    [`exp.${Date.now()}@example.com`, adminUser.id, `sha256:${expHash}`, expHash],
  );
  const expVal = await req(`/team/invitations/validate?token=${expRaw}`);
  assert.equal(expVal.data.data.state, "expired");
  const expAccept = await req("/team/invitations/accept", {
    method: "POST",
    body: { token: expRaw, name: "Late", password: "StrongPassword1!" },
  });
  assert.equal(expAccept.status, 410);

  const { rawToken: revRaw, tokenHash: revHash } = await import("node:crypto").then((c) => {
    const raw = c.randomBytes(32).toString("hex");
    return { rawToken: raw, tokenHash: c.createHash("sha256").update(raw).digest("hex") };
  });
  await database.query(
    `INSERT INTO team_invitations (email, role, team, invited_by, status, token, token_hash, expires_at)
     VALUES ($1, 'AGENT', 'Support', $2, 'REVOKED', $3, $4, now() + interval '3 days')`,
    [`rev.${Date.now()}@example.com`, adminUser.id, `sha256:${revHash}`, revHash],
  );
  const revVal = await req(`/team/invitations/validate?token=${revRaw}`);
  assert.equal(revVal.data.data.state, "revoked");
  const revAccept = await req("/team/invitations/accept", {
    method: "POST",
    body: { token: revRaw, name: "Revoked", password: "StrongPassword1!" },
  });
  assert.equal(revAccept.status, 410);
});

// ---------------------------------------------------------------------------
// Item 8: Persisted ai_settings and team_settings wiring
// ---------------------------------------------------------------------------

test("Item 8: ai_settings redacts PII, injects default_tone, enforces draft_mode and ai_enabled", async () => {
  const ticketRes = await req("/tickets", {
    method: "POST",
    cookie: customer1Cookie,
    body: {
      title: "PII test from john.doe@secret.org",
      description: "Call +1 555-234-5678 regarding card 4111 2222 3333 4444 immediately.",
    },
  });
  assert.equal(ticketRes.status, 201);
  const ticketId = ticketRes.data.data.ticket.id;

  const origGen = aiProvider.generateCompletion;
  const origCfg = aiProvider.isConfigured;
  aiProvider.isConfigured = () => true;

  let capturedPrompts = null;
  aiProvider.generateCompletion = async (args) => {
    capturedPrompts = args;
    return {
      content: JSON.stringify({ draft: "Hello! Checking your account now." }),
      model: "mock-model",
    };
  };

  try {
    await database.query(
      `UPDATE ai_settings
       SET ai_enabled = true, redact_sensitive = true,
           default_tone = 'DIRECT_CONCISE', draft_mode = 'ON_REQUEST'`,
    );

    const draftRes = await req(`/tickets/${ticketId}/ai/reply-draft`, {
      method: "POST",
      cookie: adminCookie,
      body: {},
    });
    assert.equal(draftRes.status, 200);
    assert.ok(capturedPrompts.system.includes("direct, concise"));
    assert.ok(!capturedPrompts.user.includes("john.doe@secret.org"));
    assert.ok(!capturedPrompts.user.includes("4111 2222 3333 4444"));
    assert.ok(!capturedPrompts.user.includes("555-234-5678"));
    assert.ok(capturedPrompts.user.includes("[REDACTED_EMAIL]"));
    assert.ok(capturedPrompts.user.includes("[REDACTED_CARD]"));
    assert.ok(capturedPrompts.user.includes("[REDACTED_PHONE]"));

    // Verify pure builder leaves unredacted if explicitly disabled
    const rawMsg = aiService.buildPriorityMessages(
      { title: "a@b.com", description: "4111222233334444" },
      { redactSensitive: false },
    );
    assert.ok(rawMsg.user.includes("a@b.com"));

    // draft_mode = 'OFF' blocks reply-draft with 403
    await database.query("UPDATE ai_settings SET draft_mode = 'OFF'");
    const draftOffRes = await req(`/tickets/${ticketId}/ai/reply-draft`, {
      method: "POST",
      cookie: adminCookie,
      body: {},
    });
    assert.equal(draftOffRes.status, 403);

    // ai_enabled = false disables all AI endpoints cleanly
    await database.query("UPDATE ai_settings SET ai_enabled = false");
    const classifyDisabled = await req(`/tickets/${ticketId}/ai/classify`, {
      method: "POST",
      cookie: adminCookie,
      body: {},
    });
    assert.equal(classifyDisabled.status, 403);

    const healthDisabled = await req("/tickets/ai/health", { cookie: adminCookie });
    assert.equal(healthDisabled.status, 200);
    assert.equal(healthDisabled.data.data.ai_enabled, false);
    assert.equal(healthDisabled.data.data.available, false);

    const previewDisabled = await req("/settings/ai/preview", { cookie: adminCookie });
    assert.equal(previewDisabled.status, 403);

    await assert.rejects(
      () => kbService.generateAiSuggestion({ title: "Guide" }),
      (err) => err.statusCode === 403,
    );
  } finally {
    aiProvider.generateCompletion = origGen;
    aiProvider.isConfigured = origCfg;
    await database.query(
      `UPDATE ai_settings
       SET ai_enabled = true, redact_sensitive = true, default_tone = 'FRIENDLY_PROFESSIONAL', draft_mode = 'ON_REQUEST'`,
    );
  }
});

test("Item 8: team_settings routes new tickets via ROUND_ROBIN, LEAST_BUSY, availability, fallback, and records history", async () => {
  // Pause all other agents except agent1User and agent2User so routing is deterministic
  await database.query(
    "UPDATE users SET is_available = false WHERE role = 'AGENT' AND id NOT IN ($1, $2)",
    [agent1User.id, agent2User.id],
  );

  try {
    // 1. ROUND_ROBIN + default_priority + default_team
    await database.query(
      `UPDATE team_settings
       SET default_team = 'Technical Support',
           default_priority = 'HIGH',
           assignment_method = 'ROUND_ROBIN',
           fallback_action = 'UNASSIGNED_QUEUE',
           route_available_only = true,
           last_assigned_user_id = NULL`,
    );

    const rr1 = await req("/tickets", {
      method: "POST",
      cookie: customer1Cookie,
      body: { title: "RR Ticket 1", description: "First round robin check" },
    });
    assert.equal(rr1.status, 201);
    assert.equal(rr1.data.data.ticket.priority, "HIGH");
    assert.equal(rr1.data.data.ticket.team, "Technical Support");
    const rr1Admin = await req(`/tickets/${rr1.data.data.ticket.id}`, { cookie: adminCookie });
    assert.equal(rr1Admin.data.data.ticket.assigned_agent_id, String(agent1User.id));

    // Check TICKET_CREATED + ASSIGNED in ticket_history
    const { rows: rr1Hist } = await database.query(
      "SELECT action FROM ticket_history WHERE ticket_id = $1 ORDER BY id ASC",
      [rr1.data.data.ticket.id],
    );
    assert.deepEqual(
      rr1Hist.map((r) => r.action),
      ["TICKET_CREATED", "ASSIGNED"],
    );

    const rr2 = await req("/tickets", {
      method: "POST",
      cookie: customer1Cookie,
      body: { title: "RR Ticket 2", description: "Second round robin check" },
    });
    assert.equal(rr2.status, 201);
    const rr2Admin = await req(`/tickets/${rr2.data.data.ticket.id}`, { cookie: adminCookie });
    assert.equal(rr2Admin.data.data.ticket.assigned_agent_id, String(agent2User.id));

    // 2. LEAST_BUSY (give agent1 an extra open ticket -> chooses agent2)
    await database.query("UPDATE team_settings SET assignment_method = 'LEAST_BUSY'");
    await req(`/tickets/${rr1.data.data.ticket.id}/status`, {
      method: "PATCH",
      cookie: adminCookie,
      body: { status: "IN_PROGRESS" },
    });
    // Ensure agent1 has more open than agent2
    await database.query(
      "UPDATE tickets SET assigned_agent_id = $1 WHERE id = $2",
      [agent1User.id, rr2.data.data.ticket.id],
    );

    const lb1 = await req("/tickets", {
      method: "POST",
      cookie: customer1Cookie,
      body: { title: "LB Ticket", description: "Least busy check" },
    });
    assert.equal(lb1.status, 201);
    const lb1Admin = await req(`/tickets/${lb1.data.data.ticket.id}`, { cookie: adminCookie });
    assert.equal(lb1Admin.data.data.ticket.assigned_agent_id, String(agent2User.id));

    // 3. No available agents + AUTO_RESOLVE_WARN escalates priority to HIGH
    await database.query(
      "UPDATE users SET is_available = false WHERE id IN ($1, $2)",
      [agent1User.id, agent2User.id],
    );
    await database.query(
      `UPDATE team_settings
       SET default_priority = 'LOW',
           fallback_action = 'AUTO_RESOLVE_WARN',
           route_available_only = true`,
    );

    const fbWarn = await req("/tickets", {
      method: "POST",
      cookie: customer1Cookie,
      body: { title: "Fallback warn", description: "No agents available" },
    });
    assert.equal(fbWarn.status, 201);
    assert.equal(fbWarn.data.data.ticket.priority, "HIGH");
    const fbWarnAdmin = await req(`/tickets/${fbWarn.data.data.ticket.id}`, { cookie: adminCookie });
    assert.equal(fbWarnAdmin.data.data.ticket.assigned_agent_id, null);

    // 4. No available agents + TEAM_LEAD assigns an active admin
    await database.query("UPDATE team_settings SET fallback_action = 'TEAM_LEAD'");
    const fbLead = await req("/tickets", {
      method: "POST",
      cookie: customer1Cookie,
      body: { title: "Fallback lead", description: "Escalate to team lead" },
    });
    assert.equal(fbLead.status, 201);
    const fbLeadAdmin = await req(`/tickets/${fbLead.data.data.ticket.id}`, { cookie: adminCookie });
    assert.ok(fbLeadAdmin.data.data.ticket.assigned_agent_id);
  } finally {
    await database.query("UPDATE users SET is_available = true WHERE role IN ('AGENT', 'ADMIN')");
    await database.query(
      `UPDATE team_settings
       SET default_team = 'Customer Support', default_priority = 'MEDIUM',
           assignment_method = 'MANUAL_TRIAGE', fallback_action = 'UNASSIGNED_QUEUE',
           route_available_only = true, last_assigned_user_id = NULL`,
    );
  }
});

// ---------------------------------------------------------------------------
// Item 9: Real TOTP 2FA setup, login challenge, recovery code & disable
// ---------------------------------------------------------------------------

test("Item 9: real TOTP 2FA setup, verify, login challenge, single-use recovery code, and password+code disable", async () => {
  // Initially disabled (never fake enabled)
  const init2fa = await req("/settings/profile/2fa", { cookie: customer2Cookie });
  assert.equal(init2fa.status, 200);
  assert.equal(init2fa.data.data.enabled, false);

  // Direct bypass toggle is rejected
  const bypassRes = await req("/settings/profile/2fa", {
    method: "POST",
    cookie: customer2Cookie,
    body: { enabled: true },
  });
  assert.equal(bypassRes.status, 400);

  // Start setup -> receive secret + otpauth URI
  const setupRes = await req("/settings/profile/2fa/setup", {
    method: "POST",
    cookie: customer2Cookie,
    body: {},
  });
  assert.equal(setupRes.status, 200);
  const { secret, otpauth_url } = setupRes.data.data;
  assert.ok(secret);
  assert.ok(otpauth_url.startsWith("otpauth://totp/"));

  // Wrong code rejected
  const badVerify = await req("/settings/profile/2fa/verify", {
    method: "POST",
    cookie: customer2Cookie,
    body: { code: "000000" },
  });
  assert.equal(badVerify.status, 400);

  // Valid TOTP code enables 2FA and yields 8 hashed single-use recovery codes
  const validCode = generateTotpCode(secret);
  const verifyRes = await req("/settings/profile/2fa/verify", {
    method: "POST",
    cookie: customer2Cookie,
    body: { code: validCode },
  });
  assert.equal(verifyRes.status, 200);
  assert.equal(verifyRes.data.data.enabled, true);
  const recoveryCodes = verifyRes.data.data.recovery_codes;
  assert.equal(recoveryCodes.length, 8);

  // Login requires 2FA step before /auth/me succeeds
  const step1 = await loginWithAgent(customer2User.email, "TestPass1!");
  assert.equal(step1.status, 200);
  assert.equal(step1.body.data.requires_2fa, true);
  assert.ok(step1.cookie);

  const preChallengeMe = await req("/auth/me", { cookie: step1.cookie });
  assert.equal(preChallengeMe.status, 401);

  // Wrong 2FA code fails 401
  const badChallenge = await req("/auth/login/2fa", {
    method: "POST",
    cookie: step1.cookie,
    body: { code: "000001" },
  });
  assert.equal(badChallenge.status, 401);

  // Valid recovery code completes login & is consumed single-use
  const recoveryUsed = recoveryCodes[0];
  const step2 = await req("/auth/login/2fa", {
    method: "POST",
    cookie: step1.cookie,
    body: { code: recoveryUsed },
  });
  assert.equal(step2.status, 200);
  assert.equal(step2.data.data.used_recovery_code, true);
  assert.equal(step2.data.data.recovery_codes_remaining, 7);
  const full2faCookie = step2.headers.get("set-cookie")?.split(";")[0];
  assert.ok(full2faCookie);

  const postMe = await req("/auth/me", { cookie: full2faCookie });
  assert.equal(postMe.status, 200);
  assert.equal(postMe.data.data.user.email, customer2User.email);

  // Replaying same recovery code on a new login challenge fails 401
  const replayStep1 = await loginWithAgent(customer2User.email, "TestPass1!");
  const replayStep2 = await req("/auth/login/2fa", {
    method: "POST",
    cookie: replayStep1.cookie,
    body: { code: recoveryUsed },
  });
  assert.equal(replayStep2.status, 401);

  // Disable requires password AND code
  const wrongPwDisable = await req("/settings/profile/2fa/disable", {
    method: "POST",
    cookie: full2faCookie,
    body: { password: "WrongPassword!", code: generateTotpCode(secret) },
  });
  assert.equal(wrongPwDisable.status, 400);

  const disableRes = await req("/settings/profile/2fa/disable", {
    method: "POST",
    cookie: full2faCookie,
    body: { password: "TestPass1!", code: generateTotpCode(secret) },
  });
  assert.equal(disableRes.status, 200);
  assert.equal(disableRes.data.data.enabled, false);
});

// ---------------------------------------------------------------------------
// Item 10: Real sessions (user agent + IP, never San Francisco, US)
// ---------------------------------------------------------------------------

test("Item 10: sessions report parsed user agent, IP, and Location unavailable, and support revoke-others", async () => {
  const loginA = await loginWithAgent(
    customer1User.email,
    "TestPass1!",
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/126.0.0.0",
  );
  const loginB = await loginWithAgent(
    customer1User.email,
    "TestPass1!",
    "Mozilla/5.0 (X11; Linux x86_64; rv:127.0) Firefox/127.0",
  );

  const sessionsRes = await req("/settings/sessions", {
    cookie: loginB.cookie,
    headers: { "User-Agent": "Mozilla/5.0 (X11; Linux x86_64; rv:127.0) Firefox/127.0" },
  });
  assert.equal(sessionsRes.status, 200);
  const { current_session, other_sessions } = sessionsRes.data.data;
  assert.equal(current_session.browser, "Firefox on Linux");
  assert.equal(current_session.location, "Location unavailable");
  assert.ok(current_session.ip_address);
  assert.ok(other_sessions.length >= 1);
  assert.ok(other_sessions.every((s) => s.location === "Location unavailable"));
  assert.ok(other_sessions.some((s) => s.browser === "Chrome on Windows"));

  // Revoke others destroys loginA session while preserving loginB
  const revokeRes = await req("/settings/sessions/revoke-others", {
    method: "POST",
    cookie: loginB.cookie,
    body: {},
  });
  assert.equal(revokeRes.status, 200);
  assert.ok(revokeRes.data.data.revoked_count >= 1);

  assert.equal((await req("/auth/me", { cookie: loginA.cookie })).status, 401);
  assert.equal((await req("/auth/me", { cookie: loginB.cookie })).status, 200);

  // Restore customer1Cookie for subsequent tests
  customer1Cookie = loginB.cookie;
});

// ---------------------------------------------------------------------------
// Item 11: Role-scoped Global Search
// ---------------------------------------------------------------------------

test("Item 11: GET /search enforces ticket scope and KB visibility permissions", async () => {
  const unauth = await req("/search?q=billing");
  assert.equal(unauth.status, 401);

  const uniq = `ZetaSearch_${Date.now()}`;
  const t1Res = await req("/tickets", {
    method: "POST",
    cookie: customer1Cookie,
    body: { title: `${uniq} Own`, description: "Owned by customer1" },
  });
  const t2Res = await req("/tickets", {
    method: "POST",
    cookie: customer2Cookie,
    body: { title: `${uniq} Other`, description: "Owned by customer2" },
  });
  const t1Id = t1Res.data.data.ticket.id;
  const t2Id = t2Res.data.data.ticket.id;

  // Assign t1 to agent1
  await req(`/tickets/${t1Id}/assignment`, {
    method: "PATCH",
    cookie: adminCookie,
    body: { assigned_agent_id: agent1User.id },
  });

  // Insert one INTERNAL/DRAFT KB article matching uniq
  const { rows: kbCatRows } = await database.query("SELECT id FROM kb_categories LIMIT 1");
  await database.query(
    `INSERT INTO kb_articles (article_id, title, slug, summary, content, category_id, author_id, status, visibility)
     VALUES ($1, $2, $3, $4, '<p>Draft secret</p>', $5, $6, 'DRAFT', 'INTERNAL')`,
    [`KB-${Math.floor(Math.random() * 9000 + 1000)}`, `${uniq} InternalDraft`, `slug-${Date.now()}`, "Internal summary", kbCatRows[0].id, adminUser.id],
  );

  // Customer1 sees ONLY t1, NOT t2, and NOT InternalDraft
  const custSearch = await req(`/search?q=${uniq}`, { cookie: customer1Cookie });
  assert.equal(custSearch.status, 200);
  const custTicketIds = custSearch.data.data.groups.tickets.map((t) => t.id);
  assert.deepEqual(custTicketIds, [String(t1Id)]);
  assert.equal(custSearch.data.data.groups.kb_articles.length, 0);

  // Agent1 sees assigned t1 + Draft KB (since agent has publish_kb FULL/EDIT)
  const agentSearch = await req(`/search?q=${uniq}`, { cookie: agent1Cookie });
  assert.deepEqual(agentSearch.data.data.groups.tickets.map((t) => t.id), [String(t1Id)]);
  assert.equal(agentSearch.data.data.groups.kb_articles.length, 1);

  // Agent2 (unassigned) sees zero tickets for uniq
  const agent2Search = await req(`/search?q=${uniq}`, { cookie: agent2Cookie });
  assert.equal(agent2Search.data.data.groups.tickets.length, 0);

  // Admin sees both tickets and draft KB
  const adminSearch = await req(`/search?q=${uniq}`, { cookie: adminCookie });
  const adminTicketIds = adminSearch.data.data.groups.tickets.map((t) => t.id);
  assert.ok(adminTicketIds.includes(String(t1Id)) && adminTicketIds.includes(String(t2Id)));
  assert.equal(adminSearch.data.data.groups.kb_articles.length, 1);

  // Revoke publish_kb for CUSTOMER live -> search hides kb_articles permission group
  await req("/team/roles", {
    method: "PATCH",
    cookie: adminCookie,
    body: {
      permissions: [{ id: "publish_kb", customer_value: "Not allowed" }],
    },
  });
  const custHiddenKb = await req("/search?q=subscription", { cookie: customer1Cookie });
  assert.equal(custHiddenKb.data.data.permissions.can_view_kb, false);
  assert.equal(custHiddenKb.data.data.groups.kb_articles.length, 0);
  await resetRbacMatrixDefaults();
});

// ---------------------------------------------------------------------------
// Item 12: CSAT Ratings and Reports/Team Aggregation
// ---------------------------------------------------------------------------

test("Item 12: CSAT allows one 1-5 rating by ticket customer on resolved/closed ticket and updates Reports & Team performance", async () => {
  // Baseline empty CSAT
  const beforeReports = await req("/reports/analytics", { cookie: adminCookie });
  assert.equal(beforeReports.status, 200);
  assert.equal(beforeReports.data.data.analytics.csat.available, false);
  assert.equal(beforeReports.data.data.analytics.csat.average, null);

  const ticketRes = await req("/tickets", {
    method: "POST",
    cookie: customer1Cookie,
    body: { title: "CSAT Check Ticket", description: "Need verification of resolution rating" },
  });
  const ticketId = ticketRes.data.data.ticket.id;

  await req(`/tickets/${ticketId}/assignment`, {
    method: "PATCH",
    cookie: adminCookie,
    body: { assigned_agent_id: agent1User.id },
  });

  // Cannot rate an OPEN ticket (409)
  const openRate = await req(`/tickets/${ticketId}/rating`, {
    method: "POST",
    cookie: customer1Cookie,
    body: { rating: 5 },
  });
  assert.equal(openRate.status, 409);

  // Resolve the ticket
  const resolveRes = await req(`/tickets/${ticketId}/status`, {
    method: "PATCH",
    cookie: agent1Cookie,
    body: { status: "RESOLVED" },
  });
  assert.equal(resolveRes.status, 200);

  // Non-customer (agent/admin) & non-owner customer blocked (403)
  assert.equal(
    (await req(`/tickets/${ticketId}/rating`, { method: "POST", cookie: agent1Cookie, body: { rating: 5 } })).status,
    403,
  );
  assert.equal(
    (await req(`/tickets/${ticketId}/rating`, { method: "POST", cookie: customer2Cookie, body: { rating: 5 } })).status,
    403,
  );

  // Invalid / forged ratings rejected (422)
  assert.equal(
    (await req(`/tickets/${ticketId}/rating`, { method: "POST", cookie: customer1Cookie, body: { rating: 6 } })).status,
    422,
  );
  assert.equal(
    (await req(`/tickets/${ticketId}/rating`, { method: "POST", cookie: customer1Cookie, body: { rating: 4, extra: true } })).status,
    422,
  );

  // Owner customer submits valid 5-star rating -> 201
  const rateRes = await req(`/tickets/${ticketId}/rating`, {
    method: "POST",
    cookie: customer1Cookie,
    body: { rating: 5, comment: "Fast resolution!" },
  });
  assert.equal(rateRes.status, 201);
  assert.equal(rateRes.data.data.rating.rating, 5);

  // Duplicate rating rejected (409)
  const dupRes = await req(`/tickets/${ticketId}/rating`, {
    method: "POST",
    cookie: customer1Cookie,
    body: { rating: 1 },
  });
  assert.equal(dupRes.status, 409);

  // Ticket detail returns customer_rating
  const detailRes = await req(`/tickets/${ticketId}`, { cookie: customer1Cookie });
  assert.equal(detailRes.status, 200);
  assert.equal(detailRes.data.data.ticket.customer_rating.rating, 5);

  // Reports and Team performance reflect real CSAT average
  const afterReports = await req("/reports/analytics", { cookie: adminCookie });
  assert.equal(afterReports.status, 200);
  assert.equal(afterReports.data.data.analytics.csat.available, true);
  assert.equal(afterReports.data.data.analytics.csat.average, 5);
  assert.equal(afterReports.data.data.analytics.csat.total_responses, 1);

  const afterTeam = await req("/team/performance", { cookie: adminCookie });
  assert.equal(afterTeam.status, 200);
  const agentRow = afterTeam.data.data.agents.find((a) => a.agent_id === String(agent1User.id));
  assert.ok(agentRow);
  assert.equal(agentRow.csat_avg, 5);
});
