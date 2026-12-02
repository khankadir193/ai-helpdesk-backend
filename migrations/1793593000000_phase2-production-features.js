/**
 * Phase 2 production schema additions:
 *  - Item 7 (Invitations): hashed token lookup (`token_hash`) and `accepted_at`
 *  - Item 8 (Routing / Team settings): `tickets.team`, `users.is_available`,
 *    and `team_settings.last_assigned_user_id`
 *  - Item 9 (Real TOTP 2FA): pending setup secret, hashed single-use recovery
 *    codes, verification timestamp, and safe `false`/`NULL` defaults
 *  - Item 12 (CSAT): `ticket_ratings` table (1–5 rating, one per ticket)
 *
 * @type {import('node-pg-migrate').MigrationBuilder}
 */
export const up = (pgm) => {
  pgm.sql(`
    -- 1. Team invitations: SHA-256 token hashes & acceptance timestamp
    ALTER TABLE team_invitations
      ADD COLUMN IF NOT EXISTS token_hash VARCHAR(64),
      ADD COLUMN IF NOT EXISTS accepted_at TIMESTAMPTZ;

    CREATE UNIQUE INDEX IF NOT EXISTS team_invitations_token_hash_uidx
      ON team_invitations (token_hash)
      WHERE token_hash IS NOT NULL;

    UPDATE team_invitations
    SET token_hash = encode(sha256(token::bytea), 'hex')
    WHERE token_hash IS NULL
      AND token IS NOT NULL
      AND token NOT LIKE 'sha256:%';

    -- 2. Ticket routing & agent availability
    ALTER TABLE tickets
      ADD COLUMN IF NOT EXISTS team VARCHAR(100);

    ALTER TABLE users
      ADD COLUMN IF NOT EXISTS is_available BOOLEAN NOT NULL DEFAULT true;

    ALTER TABLE team_settings
      ADD COLUMN IF NOT EXISTS last_assigned_user_id BIGINT REFERENCES users(id) ON DELETE SET NULL;

    -- 3. Real 2FA TOTP columns and safe defaults (turn off fake placeholder 2FA)
    ALTER TABLE user_profiles
      ADD COLUMN IF NOT EXISTS two_factor_pending_secret VARCHAR(128),
      ADD COLUMN IF NOT EXISTS two_factor_recovery_codes JSONB NOT NULL DEFAULT '[]'::jsonb,
      ADD COLUMN IF NOT EXISTS two_factor_verified_at TIMESTAMPTZ;

    ALTER TABLE user_profiles
      ALTER COLUMN two_factor_enabled SET DEFAULT false,
      ALTER COLUMN two_factor_secret SET DEFAULT NULL;

    UPDATE user_profiles
    SET two_factor_enabled = false,
        two_factor_secret = NULL,
        two_factor_pending_secret = NULL,
        two_factor_recovery_codes = '[]'::jsonb,
        two_factor_verified_at = NULL
    WHERE two_factor_secret IS NULL OR two_factor_secret = 'authenticator-app';

    -- 4. CSAT ratings (1-5, once per resolved/closed ticket by customer)
    CREATE TABLE IF NOT EXISTS ticket_ratings (
      id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
      ticket_id BIGINT NOT NULL UNIQUE REFERENCES tickets(id) ON DELETE CASCADE,
      customer_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      assigned_agent_id BIGINT REFERENCES users(id) ON DELETE SET NULL,
      rating SMALLINT NOT NULL CHECK (rating >= 1 AND rating <= 5),
      comment VARCHAR(500),
      created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );

    CREATE INDEX IF NOT EXISTS ticket_ratings_agent_created_idx
      ON ticket_ratings (assigned_agent_id, created_at);

    CREATE INDEX IF NOT EXISTS ticket_ratings_created_idx
      ON ticket_ratings (created_at);
  `);
};

/**
 * @type {import('node-pg-migrate').MigrationBuilder}
 */
export const down = (pgm) => {
  pgm.sql(`
    DROP INDEX IF EXISTS ticket_ratings_created_idx;
    DROP INDEX IF EXISTS ticket_ratings_agent_created_idx;
    DROP TABLE IF EXISTS ticket_ratings;

    ALTER TABLE user_profiles
      ALTER COLUMN two_factor_enabled SET DEFAULT true,
      ALTER COLUMN two_factor_secret SET DEFAULT 'authenticator-app';

    ALTER TABLE user_profiles
      DROP COLUMN IF EXISTS two_factor_verified_at,
      DROP COLUMN IF EXISTS two_factor_recovery_codes,
      DROP COLUMN IF EXISTS two_factor_pending_secret;

    ALTER TABLE team_settings
      DROP COLUMN IF EXISTS last_assigned_user_id;

    ALTER TABLE users
      DROP COLUMN IF EXISTS is_available;

    ALTER TABLE tickets
      DROP COLUMN IF EXISTS team;

    DROP INDEX IF EXISTS team_invitations_token_hash_uidx;
    ALTER TABLE team_invitations
      DROP COLUMN IF EXISTS accepted_at,
      DROP COLUMN IF EXISTS token_hash;
  `);
};
