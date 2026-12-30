import crypto from "node:crypto";
import env from "../config/env.js";

/**
 * Build a sanitized single-line JSON log record without query strings,
 * cookies, tokens, or request/response bodies.
 */
export function buildRequestLogEntry(req, res, durationMs) {
  const status = res.statusCode;
  const level = status >= 500 ? "error" : status >= 400 ? "warn" : "info";
  return {
    timestamp: new Date().toISOString(),
    level,
    requestId: req.id,
    method: req.method,
    path: req.path,
    status,
    durationMs: Number(durationMs.toFixed(1)),
    userId: req.session?.userId ?? req.session?.user?.id ?? null,
  };
}

/**
 * Attach a request ID (propagated via X-Request-Id) and emit structured JSON
 * access logs upon response completion.
 */
export default function requestLogger(req, res, next) {
  const incomingId = req.get("x-request-id");
  req.id =
    typeof incomingId === "string" &&
    incomingId.trim() &&
    incomingId.length <= 128
      ? incomingId.trim()
      : crypto.randomUUID();
  res.setHeader("X-Request-Id", req.id);

  const startedAt = process.hrtime.bigint();
  res.on("finish", () => {
    if (env.isTest && process.env.LOG_REQUESTS !== "true") {
      return;
    }
    const elapsedMs = Number(process.hrtime.bigint() - startedAt) / 1e6;
    const entry = buildRequestLogEntry(req, res, elapsedMs);
    const line = JSON.stringify(entry);
    if (entry.level === "error") {
      console.error(line);
    } else {
      console.log(line);
    }
  });

  next();
}
