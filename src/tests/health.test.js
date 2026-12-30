import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import app from "../app.js";
import database from "../config/database.js";
import { validateEnv } from "../config/env.js";
import { buildRequestLogEntry } from "../middleware/requestLogger.js";
import { closeTestResources } from "./helpers/testDb.js";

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

test("GET /health and GET /api/v1/health return OK with X-Request-Id", async () => {
  for (const path of ["/health", "/api/v1/health"]) {
    const response = await fetch(`${baseUrl}${path}`);
    const body = await response.json();

    assert.equal(response.status, 200);
    assert.equal(body.status, "ok");
    assert.ok(Number.isNaN(Date.parse(body.timestamp)) === false);
    assert.ok(response.headers.get("x-request-id"));
  }
});

test("GET /ready and GET /api/v1/ready return 200 when DB is reachable and 503 when unreachable", async () => {
  for (const path of ["/ready", "/api/v1/ready"]) {
    const response = await fetch(`${baseUrl}${path}`);
    const body = await response.json();

    assert.equal(response.status, 200);
    assert.equal(body.status, "ready");
    assert.ok(Number.isNaN(Date.parse(body.timestamp)) === false);
  }

  const originalQuery = database.query;
  database.query = async () => {
    throw new Error("Simulated DB outage");
  };
  try {
    const failRes = await fetch(`${baseUrl}/api/v1/ready`);
    const failBody = await failRes.json();
    assert.equal(failRes.status, 503);
    assert.deepEqual(failBody, {
      status: "error",
      message: "Service unavailable",
    });
  } finally {
    database.query = originalQuery;
  }
});

test("structured logger omits query tokens/PII and records safe fields", () => {
  const entry = buildRequestLogEntry(
    {
      id: "req-123",
      method: "POST",
      path: "/api/v1/auth/reset-password",
      originalUrl: "/api/v1/auth/reset-password?token=secret-token",
      session: { user: { id: "user-1" } },
    },
    { statusCode: 200 },
    12.345,
  );

  assert.equal(entry.requestId, "req-123");
  assert.equal(entry.method, "POST");
  assert.equal(entry.path, "/api/v1/auth/reset-password");
  assert.equal(entry.status, 200);
  assert.equal(entry.durationMs, 12.3);
  assert.equal(entry.userId, "user-1");
  assert.equal(JSON.stringify(entry).includes("secret-token"), false);
});

test("structured logger records the authenticated session userId", () => {
  const entry = buildRequestLogEntry(
    {
      id: "req-authenticated",
      method: "POST",
      path: "/api/v1/tickets/904/comments",
      session: { userId: "qa-agent" },
    },
    { statusCode: 201 },
    10,
  );

  assert.equal(entry.userId, "qa-agent");
});

test("validateEnv fails fast in production when required security/mail/origin vars are missing", () => {
  const validProd = {
    NODE_ENV: "production",
    PORT: "3000",
    DATABASE_URL: "postgres://user:pass@localhost:5432/helpdesk",
    SESSION_SECRET: "a-very-long-production-session-secret-32chars",
    FRONTEND_ORIGIN: "https://app.example.com",
    APP_URL: "https://app.example.com",
    MAIL_TRANSPORT: "smtp",
    SMTP_HOST: "smtp.example.com",
    SMTP_FROM: "noreply@example.com",
  };

  const parsed = validateEnv(validProd);
  assert.deepEqual(parsed.corsOrigins, ["https://app.example.com"]);
  assert.equal(parsed.groqApiKey, null);

  assert.throws(
    () => validateEnv({ ...validProd, FRONTEND_ORIGIN: "" }),
    /FRONTEND_ORIGIN/,
  );
  assert.throws(
    () => validateEnv({ ...validProd, MAIL_TRANSPORT: "console" }),
    /MAIL_TRANSPORT/,
  );
  assert.throws(
    () => validateEnv({ ...validProd, SESSION_SECRET: "short" }),
    /32 characters/,
  );
});

test("unknown routes return a centralized 404 response", async () => {
  const response = await fetch(`${baseUrl}/api/v1/unknown`);
  const body = await response.json();

  assert.equal(response.status, 404);
  assert.deepEqual(body, { status: "error", message: "Route not found" });
});
