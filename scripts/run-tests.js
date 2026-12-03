import "dotenv/config";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import bcrypt from "bcrypt";

process.env.NODE_ENV = "test";

const testDatabaseUrl = process.env.TEST_DATABASE_URL?.trim();
const primaryDatabaseUrl = process.env.DATABASE_URL?.trim();

if (!testDatabaseUrl) {
  console.error("ERROR: TEST_DATABASE_URL is not set. Refusing to run tests without an isolated test DB.");
  process.exit(1);
}

if (primaryDatabaseUrl && testDatabaseUrl === primaryDatabaseUrl) {
  console.error("ERROR: TEST_DATABASE_URL must not equal DATABASE_URL.");
  process.exit(1);
}

const backendRoot = path.resolve(import.meta.dirname, "..");

function runMigrationsOnTestDb() {
  const migrateBin = path.join(
    backendRoot,
    "node_modules",
    "node-pg-migrate",
    "bin",
    "node-pg-migrate.js",
  );
  const res = spawnSync(process.execPath, [migrateBin, "up"], {
    cwd: backendRoot,
    stdio: "inherit",
    env: {
      ...process.env,
      NODE_ENV: "test",
      DATABASE_URL: testDatabaseUrl,
    },
  });
  if (res.status !== 0) {
    process.exit(res.status ?? 1);
  }
}

async function resetAndSeedTestDatabase() {
  const { default: database } = await import("../src/config/database.js");
  const { resetRbacMatrixDefaults } = await import("../src/tests/helpers/testDb.js");
  const { seedKnowledgeBase } = await import("./seed_kb.js");

  try {
    await database.query(`
      TRUNCATE TABLE
        rate_limit_hits,
        password_reset_tokens,
        ai_suggestions,
        kb_article_feedback,
        kb_article_versions,
        kb_articles,
        kb_categories,
        notifications,
        ticket_ratings,
        ticket_comments,
        ticket_history,
        tickets,
        categories,
        team_access_requests,
        team_invitations,
        team_role_permissions,
        team_settings,
        ai_settings,
        workspace_settings,
        user_notification_settings,
        user_profiles,
        users
      RESTART IDENTITY CASCADE
    `);

    const sessionsCheck = await database.query(
      "SELECT to_regclass('public.sessions') AS tbl",
    );
    if (sessionsCheck.rows[0]?.tbl) {
      await database.query("TRUNCATE TABLE sessions");
    }

    const [adminHash, agentHash, customerHash] = await Promise.all([
      bcrypt.hash("khanAdmin@543", 10),
      bcrypt.hash("khanAgent@543", 10),
      bcrypt.hash("khanCustomer@543", 10),
    ]);

    const adminRes = await database.query(
      `INSERT INTO users (name, email, password_hash, role, is_active)
       VALUES ($1, $2, $3, 'ADMIN', true)
       RETURNING id`,
      ["Alex Morgan", "admin@example.com", adminHash],
    );
    const adminId = adminRes.rows[0].id;

    const agentRes = await database.query(
      `INSERT INTO users (name, email, password_hash, role, is_active)
       VALUES ($1, $2, $3, 'AGENT', true)
       RETURNING id`,
      ["Jordan Lee", "agent@example.com", agentHash],
    );
    const agentId = agentRes.rows[0].id;

    const customerRes = await database.query(
      `INSERT INTO users (name, email, password_hash, role, is_active)
       VALUES ($1, $2, $3, 'CUSTOMER', true)
       RETURNING id`,
      ["Sam Rivera", "customer@example.com", customerHash],
    );
    const customerId = customerRes.rows[0].id;

    // Seed enough active agents for team directory pagination tests (10+ members).
    for (let i = 1; i <= 7; i += 1) {
      await database.query(
        `INSERT INTO users (name, email, password_hash, role, is_active)
         VALUES ($1, $2, $3, 'AGENT', true)`,
        [`Support Specialist ${i}`, `agent${i}@example.com`, agentHash],
      );
    }

    await database.query("INSERT INTO ai_settings DEFAULT VALUES");
    await database.query(
      "INSERT INTO team_settings (assignment_method) VALUES ('MANUAL_TRIAGE')",
    );
    await database.query(
      "INSERT INTO workspace_settings (owner_id) VALUES ($1)",
      [adminId],
    );

    await resetRbacMatrixDefaults();

    const catRes = await database.query(
      `INSERT INTO categories (name, description, is_active)
       VALUES
         ('General Support', 'General product and account questions', true),
         ('Billing & Payments', 'Invoices, subscriptions, and payment methods', true)
       RETURNING id`,
    );
    const generalCategoryId = catRes.rows[0].id;

    await database.query(
      `INSERT INTO tickets (
         title, description, customer_id, assigned_agent_id, category_id,
         priority, status, created_at, updated_at
       )
       VALUES ($1, $2, $3, $4, $5, 'MEDIUM', 'OPEN', NOW() - INTERVAL '3 hours', NOW() - INTERVAL '3 hours')`,
      [
        "Seeded open support ticket",
        "Sample open ticket for test suite baseline.",
        customerId,
        agentId,
        generalCategoryId,
      ],
    );

    await database.query(
      `INSERT INTO tickets (
         title, description, customer_id, assigned_agent_id, category_id,
         priority, status, resolved_at, created_at, updated_at
       )
       VALUES (
         $1, $2, $3, $4, $5, 'HIGH', 'RESOLVED',
         NOW() - INTERVAL '1 hour', NOW() - INTERVAL '2 hours', NOW() - INTERVAL '1 hour'
       )`,
      [
        "Seeded resolved SLA ticket",
        "Sample resolved ticket within SLA target for team metrics.",
        customerId,
        agentId,
        generalCategoryId,
      ],
    );

    await seedKnowledgeBase({ quiet: true });
  } finally {
    await database.close();
  }
}

function runTestFiles() {
  const testsDir = path.join(backendRoot, "src", "tests");
  const testFiles = fs
    .readdirSync(testsDir)
    .filter((file) => file.endsWith(".test.js"))
    .sort()
    .map((file) => path.join("src", "tests", file));

  const res = spawnSync(
    process.execPath,
    ["--test", "--test-concurrency=1", ...testFiles],
    {
      cwd: backendRoot,
      stdio: "inherit",
      env: {
        ...process.env,
        NODE_ENV: "test",
        MAIL_TRANSPORT: "console",
      },
    },
  );

  process.exit(res.status ?? 1);
}

runMigrationsOnTestDb();
await resetAndSeedTestDatabase();
runTestFiles();
