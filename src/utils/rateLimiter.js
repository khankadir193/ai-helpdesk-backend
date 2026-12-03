import { rateLimit, ipKeyGenerator } from "express-rate-limit";
import database from "../config/database.js";
import env from "../config/env.js";

/**
 * PostgreSQL-backed store for express-rate-limit v8 so limits are shared
 * across worker/instance restarts without requiring Redis.
 */
export class PgRateLimitStore {
  constructor({ prefix = "rl", windowMs = 15 * 60 * 1000 } = {}) {
    this.prefix = prefix;
    this.windowMs = windowMs;
    this.localKeys = false;
  }

  init(options) {
    if (options?.windowMs) {
      this.windowMs = options.windowMs;
    }
  }

  _scopedKey(key) {
    return `${this.prefix}:${key}`;
  }

  async get(key) {
    const scopedKey = this._scopedKey(key);
    const { rows } = await database.query(
      `SELECT hits, reset_at
       FROM rate_limit_hits
       WHERE key = $1 AND reset_at > NOW()`,
      [scopedKey],
    );
    if (!rows[0]) {
      return undefined;
    }
    return {
      totalHits: Number(rows[0].hits),
      resetTime: new Date(rows[0].reset_at),
    };
  }

  async increment(key) {
    const scopedKey = this._scopedKey(key);
    const nextResetAt = new Date(Date.now() + this.windowMs);

    const { rows } = await database.query(
      `INSERT INTO rate_limit_hits (key, hits, reset_at)
       VALUES ($1, 1, $2)
       ON CONFLICT (key) DO UPDATE
         SET hits = CASE
                      WHEN rate_limit_hits.reset_at <= NOW() THEN 1
                      ELSE rate_limit_hits.hits + 1
                    END,
             reset_at = CASE
                          WHEN rate_limit_hits.reset_at <= NOW() THEN EXCLUDED.reset_at
                          ELSE rate_limit_hits.reset_at
                        END
       RETURNING hits, reset_at`,
      [scopedKey, nextResetAt],
    );

    // Opportunistic expired-row cleanup (~1% of requests)
    if (Math.random() < 0.01) {
      database
        .query("DELETE FROM rate_limit_hits WHERE reset_at <= NOW()")
        .catch(() => {});
    }

    return {
      totalHits: Number(rows[0].hits),
      resetTime: new Date(rows[0].reset_at),
    };
  }

  async decrement(key) {
    const scopedKey = this._scopedKey(key);
    await database.query(
      `UPDATE rate_limit_hits
       SET hits = GREATEST(hits - 1, 0)
       WHERE key = $1 AND reset_at > NOW()`,
      [scopedKey],
    );
  }

  async resetKey(key) {
    const scopedKey = this._scopedKey(key);
    await database.query("DELETE FROM rate_limit_hits WHERE key = $1", [
      scopedKey,
    ]);
  }

  async resetAll() {
    await database.query("DELETE FROM rate_limit_hits WHERE key LIKE $1", [
      `${this.prefix}:%`,
    ]);
  }
}

/**
 * Create a rate limiter backed by PostgreSQL (`rate_limit_hits`).
 */
export function createRateLimiter({
  prefix,
  windowMs,
  prodLimit,
  devLimit = 1000,
  limit,
  keyByUser = true,
  message,
}) {
  const effectiveLimit =
    typeof limit === "number"
      ? limit
      : env.isProduction
        ? prodLimit
        : devLimit;

  return rateLimit({
    windowMs,
    limit: effectiveLimit,
    standardHeaders: "draft-8",
    legacyHeaders: false,
    passOnStoreError: true,
    store: new PgRateLimitStore({ prefix, windowMs }),
    keyGenerator: (req) => {
      const clientIp = req.ip || req.socket?.remoteAddress || "127.0.0.1";
      const normalizedIp = ipKeyGenerator(clientIp);
      return keyByUser && req.session?.userId
        ? `${normalizedIp}_user_${req.session.userId}`
        : normalizedIp;
    },
    message: {
      status: "error",
      message,
    },
    skipSuccessfulRequests: false,
  });
}
