/**
 * Add nullable `created_by` column to `tickets` so ticket creators remain
 * explicitly recorded even when a staff member logs a ticket on behalf of a
 * customer.
 *
 * Backfill order:
 *  1. Earliest `ticket_history` row with action = 'TICKET_CREATED' and a non-null `changed_by`.
 *  2. Fallback to `customer_id` for tickets without a creation history entry.
 *
 * Rollback (`down`): drops `idx_tickets_created_by` and `tickets.created_by`.
 *
 * @type {import('node-pg-migrate').MigrationBuilder}
 */
export const up = (pgm) => {
  pgm.sql(`
    ALTER TABLE tickets
      ADD COLUMN IF NOT EXISTS created_by BIGINT REFERENCES users(id) ON DELETE SET NULL;

    CREATE INDEX IF NOT EXISTS idx_tickets_created_by
      ON tickets (created_by);

    UPDATE tickets t
    SET created_by = sub.changed_by
    FROM (
      SELECT DISTINCT ON (ticket_id) ticket_id, changed_by
      FROM ticket_history
      WHERE action = 'TICKET_CREATED' AND changed_by IS NOT NULL
      ORDER BY ticket_id, id ASC
    ) sub
    WHERE t.id = sub.ticket_id
      AND t.created_by IS NULL;

    UPDATE tickets
    SET created_by = customer_id
    WHERE created_by IS NULL;
  `);
};

export const down = (pgm) => {
  pgm.sql(`
    DROP INDEX IF EXISTS idx_tickets_created_by;
    ALTER TABLE tickets DROP COLUMN IF EXISTS created_by;
  `);
};
