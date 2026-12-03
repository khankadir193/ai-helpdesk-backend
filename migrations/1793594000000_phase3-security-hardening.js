/**
 * Phase 3 security & production hardening schema additions:
 *  - Item 14 (Auth completeness): `password_reset_tokens` (SHA-256 token hash,
 *    1-hour expiry, single-use `used_at`)
 *  - Item 16 (Shared rate limiting): `rate_limit_hits` PostgreSQL store
 *
 * @type {import('node-pg-migrate').MigrationBuilder}
 */
export const up = (pgm) => {
  pgm.sql(`
    CREATE TABLE IF NOT EXISTS password_reset_tokens (
      id BIGSERIAL PRIMARY KEY,
      user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      token_hash VARCHAR(64) NOT NULL UNIQUE,
      expires_at TIMESTAMPTZ NOT NULL,
      used_at TIMESTAMPTZ,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );

    CREATE INDEX IF NOT EXISTS password_reset_tokens_user_id_idx
      ON password_reset_tokens (user_id);

    CREATE INDEX IF NOT EXISTS password_reset_tokens_expires_at_idx
      ON password_reset_tokens (expires_at);

    CREATE TABLE IF NOT EXISTS rate_limit_hits (
      key TEXT PRIMARY KEY,
      hits INTEGER NOT NULL DEFAULT 1,
      reset_at TIMESTAMPTZ NOT NULL
    );

    CREATE INDEX IF NOT EXISTS rate_limit_hits_reset_at_idx
      ON rate_limit_hits (reset_at);
  `);
};

export const down = (pgm) => {
  pgm.sql(`
    DROP TABLE IF EXISTS rate_limit_hits;
    DROP TABLE IF EXISTS password_reset_tokens;
  `);
};
