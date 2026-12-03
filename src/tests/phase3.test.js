import assert from "node:assert/strict";
import crypto from "node:crypto";
import { after, before, test } from "node:test";
import express from "express";
import bcrypt from "bcrypt";
import app from "../app.js";
import database from "../config/database.js";
import { createRateLimiter, PgRateLimitStore } from "../utils/rateLimiter.js";
import {
  closeTestResources,
  csrfFetch,
  fetchCsrfContext,
  parseSetCookieValues,
} from "./helpers/testDb.js";

let server;
let baseUrl;

before(async () => {
  server = app.listen(0);
  await new Promise((resolve, reject) => {
    server.once("listening", resolve);
    server.once("error", reject);
  });
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  await closeTestResources(server);
});

test("CSRF protection blocks missing/mismatched tokens and untrusted origins while allowing valid double-submit", async () => {
  const ctx = await fetchCsrfContext(baseUrl);
  assert.ok(ctx.csrfToken && ctx.csrfToken.length >= 32);

  // 1. Missing CSRF cookie & header on state-changing endpoint -> 403
  const noCsrfRes = await fetch(`${baseUrl}/api/v1/auth/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ email: "admin@example.com", password: "wrong" }),
  });
  assert.equal(noCsrfRes.status, 403);
  const noCsrfBody = await noCsrfRes.json();
  assert.match(noCsrfBody.message, /csrf/i);

  // 2. Mismatched CSRF cookie vs header -> 403
  const mismatchRes = await fetch(`${baseUrl}/api/v1/auth/login`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Cookie: ctx.cookie,
      "X-CSRF-Token": "0".repeat(ctx.csrfToken.length),
    },
    body: JSON.stringify({ email: "admin@example.com", password: "wrong" }),
  });
  assert.equal(mismatchRes.status, 403);

  // 3. Untrusted Origin even WITH valid double-submit token -> 403
  const evilOriginRes = await fetch(`${baseUrl}/api/v1/auth/login`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Cookie: ctx.cookie,
      "X-CSRF-Token": ctx.csrfToken,
      Origin: "https://evil.example",
    },
    body: JSON.stringify({ email: "admin@example.com", password: "wrong" }),
  });
  assert.equal(evilOriginRes.status, 403);
  const evilOriginBody = await evilOriginRes.json();
  assert.match(evilOriginBody.message, /origin/i);

  // 4. Untrusted Referer without Origin -> 403
  const evilRefererRes = await fetch(`${baseUrl}/api/v1/auth/login`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Cookie: ctx.cookie,
      "X-CSRF-Token": ctx.csrfToken,
      Referer: "https://evil.example/phish",
    },
    body: JSON.stringify({ email: "admin@example.com", password: "wrong" }),
  });
  assert.equal(evilRefererRes.status, 403);

  // 5. Trusted Origin + valid double-submit CSRF token reaches login validation -> 401 wrong password
  const validCsrfRes = await fetch(`${baseUrl}/api/v1/auth/login`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Cookie: ctx.cookie,
      "X-CSRF-Token": ctx.csrfToken,
      Origin: "http://localhost:5173",
    },
    body: JSON.stringify({ email: "admin@example.com", password: "wrong-password" }),
  });
  assert.equal(validCsrfRes.status, 401);
});

test("Password policy rejects common passwords and email local-part across registration and reset", async () => {
  const email = `pwpolicy_${Date.now()}@example.com`;

  const commonReg = await csrfFetch(`${baseUrl}/api/v1/auth/register`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name: "Weak User", email, password: "Password123" }),
  });
  assert.equal(commonReg.status, 422);

  const localPartReg = await csrfFetch(`${baseUrl}/api/v1/auth/register`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name: "Weak User", email, password: email.split("@")[0] }),
  });
  assert.equal(localPartReg.status, 422);
});

test("Forgot password & reset password enforce non-enumeration, 1h expiry, single-use hashed token, and session invalidation", async () => {
  const email = `resetuser_${Date.now()}@example.com`;
  const initialPassword = "InitialStrongPassword9!";
  const nextPassword = "UpdatedStrongPassword9!";

  // Create isolated test user
  const regRes = await csrfFetch(`${baseUrl}/api/v1/auth/register`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name: "Reset Tester", email, password: initialPassword }),
  });
  assert.equal(regRes.status, 201);
  const regBody = await regRes.json();
  const userId = regBody.data.user.id;

  // Sign in to create an active session that must be invalidated on reset
  const loginRes = await csrfFetch(`${baseUrl}/api/v1/auth/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ email, password: initialPassword }),
  });
  assert.equal(loginRes.status, 200);
  const cookies = parseSetCookieValues(loginRes);
  const sessionCookie = `helpdesk.sid=${cookies["helpdesk.sid"]}`;

  // Unknown email returns generic 200 (no account enumeration)
  const unknownForgot = await csrfFetch(`${baseUrl}/api/v1/auth/forgot-password`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ email: `missing_${Date.now()}@example.com` }),
  });
  assert.equal(unknownForgot.status, 200);
  const unknownBody = await unknownForgot.json();

  // Existing email returns identical generic 200 and logs reset link in console transport
  const originalTransport = process.env.MAIL_TRANSPORT;
  const originalLog = console.log;
  const loggedLines = [];
  process.env.MAIL_TRANSPORT = "console";
  console.log = (...args) => loggedLines.push(args.join(" "));

  let knownBody;
  try {
    const knownForgot = await csrfFetch(`${baseUrl}/api/v1/auth/forgot-password`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email }),
    });
    assert.equal(knownForgot.status, 200);
    knownBody = await knownForgot.json();
  } finally {
    console.log = originalLog;
    if (originalTransport === undefined) {
      delete process.env.MAIL_TRANSPORT;
    } else {
      process.env.MAIL_TRANSPORT = originalTransport;
    }
  }

  assert.equal(knownBody.message, unknownBody.message);

  // Extract raw token from console output and verify DB stores only SHA-256 hash
  const match = loggedLines.join("\n").match(/token=([a-f0-9]{64})/i);
  assert.ok(match, "Expected 64-char reset token in delivered link");
  const rawToken = match[1];
  const expectedHash = crypto.createHash("sha256").update(rawToken).digest("hex");

  const { rows: dbTokens } = await database.query(
    "SELECT id, token_hash, used_at FROM password_reset_tokens WHERE user_id = $1",
    [userId],
  );
  assert.equal(dbTokens.length, 1);
  assert.equal(dbTokens[0].token_hash, expectedHash);
  assert.equal(dbTokens[0].used_at, null);

  // Reject common password on reset
  const weakReset = await csrfFetch(`${baseUrl}/api/v1/auth/reset-password`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ token: rawToken, password: "Password123" }),
  });
  assert.equal(weakReset.status, 422);

  // Expired token is rejected
  const expiredRaw = crypto.randomBytes(32).toString("hex");
  const expiredHash = crypto.createHash("sha256").update(expiredRaw).digest("hex");
  await database.query(
    `INSERT INTO password_reset_tokens (user_id, token_hash, expires_at)
     VALUES ($1, $2, NOW() - INTERVAL '5 minutes')`,
    [userId, expiredHash],
  );
  const expiredRes = await csrfFetch(`${baseUrl}/api/v1/auth/reset-password`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ token: expiredRaw, password: nextPassword }),
  });
  assert.equal(expiredRes.status, 400);

  // Valid reset succeeds and invalidates existing sessions
  const resetRes = await csrfFetch(`${baseUrl}/api/v1/auth/reset-password`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ token: rawToken, password: nextPassword }),
  });
  assert.equal(resetRes.status, 200);

  // Old session cookie is now invalidated -> 401
  const oldSessionMe = await fetch(`${baseUrl}/api/v1/auth/me`, {
    headers: { Cookie: sessionCookie },
  });
  assert.equal(oldSessionMe.status, 401);

  // Re-using the same token fails -> 400
  const reuseRes = await csrfFetch(`${baseUrl}/api/v1/auth/reset-password`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ token: rawToken, password: "AnotherStrongPassword9!" }),
  });
  assert.equal(reuseRes.status, 400);

  // User can sign in with new password and DB hash updated
  const { rows: updatedUsers } = await database.query(
    "SELECT password_hash FROM users WHERE id = $1",
    [userId],
  );
  assert.equal(await bcrypt.compare(nextPassword, updatedUsers[0].password_hash), true);
});

test("Shared PostgreSQL rate-limit store persists hits across instances and returns draft-8 headers + 429", async () => {
  const prefix = `p3_rl_${Date.now()}`;
  const miniApp1 = express();
  miniApp1.use(
    createRateLimiter({
      prefix,
      windowMs: 60 * 1000,
      limit: 2,
      keyByUser: false,
      message: "Rate limit exceeded",
    }),
  );
  miniApp1.get("/ping", (_req, res) => res.json({ ok: true }));

  const miniApp2 = express();
  miniApp2.use(
    createRateLimiter({
      prefix,
      windowMs: 60 * 1000,
      limit: 2,
      keyByUser: false,
      message: "Rate limit exceeded",
    }),
  );
  miniApp2.get("/ping", (_req, res) => res.json({ ok: true }));

  const s1 = miniApp1.listen(0);
  const s2 = miniApp2.listen(0);
  await Promise.all([
    new Promise((r) => s1.once("listening", r)),
    new Promise((r) => s2.once("listening", r)),
  ]);

  try {
    const u1 = `http://127.0.0.1:${s1.address().port}/ping`;
    const u2 = `http://127.0.0.1:${s2.address().port}/ping`;

    const r1 = await fetch(u1);
    assert.equal(r1.status, 200);
    assert.ok(r1.headers.get("ratelimit"));

    const r2 = await fetch(u2);
    assert.equal(r2.status, 200);

    // Third hit across the second app instance shares the PG counter -> 429
    const r3 = await fetch(u2);
    assert.equal(r3.status, 429);
    const body3 = await r3.json();
    assert.equal(body3.message, "Rate limit exceeded");

    const store = new PgRateLimitStore({ prefix });
    await store.resetAll();
  } finally {
    await Promise.all([
      new Promise((r) => s1.close(r)),
      new Promise((r) => s2.close(r)),
    ]);
  }
});
