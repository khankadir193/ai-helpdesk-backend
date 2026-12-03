import "dotenv/config";

const DEFAULT_LOCAL_ORIGINS = [
  "http://localhost:3000",
  "http://localhost:5173",
  "http://localhost:4173",
  "http://127.0.0.1:3000",
  "http://127.0.0.1:5173",
  "http://127.0.0.1:4173",
];

const PLACEHOLDER_SECRETS = new Set([
  "secret",
  "changeme",
  "change-me",
  "dev-secret",
  "your-session-secret",
  "supersecret",
]);

function parseOriginsList(value) {
  return String(value || "")
    .split(",")
    .map((origin) => origin.trim().replace(/\/+$/, ""))
    .filter(Boolean);
}

/**
 * Validate runtime environment variables and derive normalized config.
 * Exported for isolated unit testing in addition to boot-time validation.
 */
export function validateEnv(rawEnv = process.env) {
  const port = Number.parseInt(rawEnv.PORT || "3000", 10);

  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error("PORT must be an integer between 1 and 65535");
  }

  const nodeEnv = rawEnv.NODE_ENV || "development";
  const isProduction = nodeEnv === "production";
  const isTest = nodeEnv === "test";

  const databaseUrl = isTest ? rawEnv.TEST_DATABASE_URL : rawEnv.DATABASE_URL;

  if (!databaseUrl) {
    throw new Error(
      isTest
        ? "TEST_DATABASE_URL must be set when NODE_ENV=test (refusing to run tests against DATABASE_URL)"
        : "DATABASE_URL must be set",
    );
  }

  // Groq (AI features). Optional at boot: AI endpoints return 503 / fallback when absent.
  const groqApiKey = rawEnv.GROQ_API_KEY || null;
  const groqModel = rawEnv.GROQ_MODEL || "llama-3.3-70b-versatile";

  const groqTimeoutMs = rawEnv.GROQ_TIMEOUT_MS
    ? Number.parseInt(rawEnv.GROQ_TIMEOUT_MS, 10)
    : 15000;
  if (!Number.isInteger(groqTimeoutMs) || groqTimeoutMs < 1000) {
    throw new Error("GROQ_TIMEOUT_MS must be an integer of at least 1000 (ms)");
  }

  const sessionSecret = rawEnv.SESSION_SECRET;
  if (!sessionSecret) {
    throw new Error("SESSION_SECRET must be set");
  }
  if (isProduction) {
    if (sessionSecret.length < 32) {
      throw new Error(
        "SESSION_SECRET must be at least 32 characters in production",
      );
    }
    if (PLACEHOLDER_SECRETS.has(sessionSecret.trim().toLowerCase())) {
      throw new Error(
        "SESSION_SECRET must not use a placeholder value in production",
      );
    }
  }

  const configuredOrigins = parseOriginsList(
    rawEnv.FRONTEND_ORIGIN || rawEnv.FRONTEND_URL,
  );
  if (isProduction && configuredOrigins.length === 0) {
    throw new Error(
      "FRONTEND_ORIGIN or FRONTEND_URL must be set in production",
    );
  }

  for (const origin of configuredOrigins) {
    if (!/^https?:\/\/[^/\s]+$/i.test(origin)) {
      throw new Error(`Invalid CORS origin configured: ${origin}`);
    }
  }

  const corsOrigins = isProduction
    ? configuredOrigins
    : Array.from(new Set([...DEFAULT_LOCAL_ORIGINS, ...configuredOrigins]));

  const appUrl = String(
    rawEnv.APP_URL || rawEnv.FRONTEND_URL || (isProduction ? "" : "http://localhost:5173"),
  )
    .trim()
    .replace(/\/+$/, "");

  if (isProduction && !appUrl) {
    throw new Error("APP_URL or FRONTEND_URL must be set in production");
  }

  const mailTransport = String(rawEnv.MAIL_TRANSPORT || "")
    .toLowerCase()
    .trim();
  const smtpHost = String(rawEnv.SMTP_HOST || "").trim();
  const smtpFrom = String(rawEnv.SMTP_FROM || rawEnv.MAIL_FROM || "").trim();

  if (isProduction) {
    if (mailTransport !== "smtp") {
      throw new Error(
        "MAIL_TRANSPORT must be set to 'smtp' in production",
      );
    }
    if (!smtpHost || !smtpFrom) {
      throw new Error(
        "SMTP_HOST and SMTP_FROM (or MAIL_FROM) must be set in production",
      );
    }
  } else if (mailTransport === "smtp" && (!smtpHost || !smtpFrom)) {
    throw new Error(
      "SMTP_HOST and SMTP_FROM (or MAIL_FROM) are required when MAIL_TRANSPORT=smtp",
    );
  }

  return Object.freeze({
    nodeEnv,
    isProduction,
    isTest,
    port,
    databaseUrl,
    sessionSecret,
    corsOrigins,
    appUrl,
    mailTransport,
    groqApiKey,
    groqModel,
    groqTimeoutMs,
  });
}

const env = validateEnv(process.env);

export default env;
