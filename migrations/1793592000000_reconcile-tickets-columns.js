/**
 * Reconciles schema drift on `tickets` so a fresh database created from
 * migrations matches production: adds `source`, `tags`, and `attachments`
 * with the exact live types and defaults, safe idempotent CHECK constraints,
 * and a GIN index on `tags`.
 *
 * Rollback note: `down` drops `idx_tickets_tags_gin`, the added CHECK
 * constraints, and the three columns (`source`, `tags`, `attachments`). Any
 * data stored in those columns will be lost on rollback; do NOT run `down` in
 * production without backing up `tickets` first.
 *
 * @type {import('node-pg-migrate').MigrationBuilder}
 */
export const up = (pgm) => {
  pgm.sql(`
    ALTER TABLE tickets
      ADD COLUMN IF NOT EXISTS source VARCHAR(50) DEFAULT 'Email',
      ADD COLUMN IF NOT EXISTS tags TEXT[] DEFAULT '{}'::text[],
      ADD COLUMN IF NOT EXISTS attachments JSONB DEFAULT '[]'::jsonb;

    DO $$
    BEGIN
      IF NOT EXISTS (
        SELECT 1 FROM pg_constraint WHERE conname = 'tickets_source_check'
      ) THEN
        ALTER TABLE tickets
          ADD CONSTRAINT tickets_source_check
          CHECK (source IS NULL OR source IN ('Email', 'Phone', 'Chat', 'Web', 'Portal'));
      END IF;

      IF NOT EXISTS (
        SELECT 1 FROM pg_constraint WHERE conname = 'tickets_attachments_array_check'
      ) THEN
        ALTER TABLE tickets
          ADD CONSTRAINT tickets_attachments_array_check
          CHECK (attachments IS NULL OR jsonb_typeof(attachments) = 'array');
      END IF;
    END $$;

    CREATE INDEX IF NOT EXISTS idx_tickets_tags_gin ON tickets USING GIN (tags);
  `);
};

/**
 * @type {import('node-pg-migrate').MigrationBuilder}
 */
export const down = (pgm) => {
  pgm.sql(`
    DROP INDEX IF EXISTS idx_tickets_tags_gin;
    ALTER TABLE tickets DROP CONSTRAINT IF EXISTS tickets_attachments_array_check;
    ALTER TABLE tickets DROP CONSTRAINT IF EXISTS tickets_source_check;
    ALTER TABLE tickets
      DROP COLUMN IF EXISTS attachments,
      DROP COLUMN IF EXISTS tags,
      DROP COLUMN IF EXISTS source;
  `);
};
