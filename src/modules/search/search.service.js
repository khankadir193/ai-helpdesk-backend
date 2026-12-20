import database from "../../config/database.js";
import permissions from "../../utils/permissions.js";

const DEFAULT_LIMIT = 5;
const MAX_LIMIT = 10;
const MAX_QUERY_LENGTH = 100;

/**
 * Search across tickets and knowledge base articles strictly within the
 * authenticated user's live RBAC scopes.
 *
 * @param {{ id: string|number, role: string }} user
 * @param {{ q?: string, limit?: string|number }} queryParams
 */
async function globalSearch(user, queryParams = {}) {
  const rawQuery = typeof queryParams.q === "string" ? queryParams.q.trim() : "";
  const q = rawQuery.slice(0, MAX_QUERY_LENGTH);
  const parsedLimit = parseInt(queryParams.limit, 10);
  const limit = Number.isFinite(parsedLimit) && parsedLimit >= 1
    ? Math.min(parsedLimit, MAX_LIMIT)
    : DEFAULT_LIMIT;

  const [ticketScope, canCreate, kbScope] = await Promise.all([
    permissions.getTicketScope(user.role, "view_tickets"),
    permissions.hasPermission(user.role, "create_tickets"),
    permissions.getKbScope(user.role),
  ]);

  const canViewTickets = ticketScope !== "NONE" || canCreate;
  const canViewKb = kbScope !== "NONE";

  if (!q) {
    return {
      query: "",
      groups: {
        tickets: [],
        kb_articles: [],
      },
      permissions: {
        can_view_tickets: canViewTickets,
        can_view_kb: canViewKb,
      },
    };
  }

  let tickets = [];
  if (canViewTickets) {
    const conditions = [];
    const values = [];

    const visibility = permissions.buildTicketVisibilityClause(
      ticketScope,
      user,
      canCreate,
      "t",
      values.length + 1,
    );
    if (visibility.clause !== "TRUE") {
      values.push(...visibility.values);
      conditions.push(visibility.clause);
    }

    const idMatch = q.match(/^(?:TCK-)?(\d+)$/i);
    if (idMatch) {
      values.push(idMatch[1]);
      values.push(`%${q}%`);
      conditions.push(
        `(t.id = $${values.length - 1} OR t.title ILIKE $${values.length} OR c.name ILIKE $${values.length})`,
      );
    } else {
      values.push(`%${q}%`);
      const p = `$${values.length}`;
      conditions.push(
        `(t.title ILIKE ${p} OR t.description ILIKE ${p} OR c.name ILIKE ${p} OR c.email ILIKE ${p})`,
      );
    }

    values.push(limit);
    const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";
    const { rows } = await database.query(
      `SELECT t.id::text AS id,
              t.title,
              t.status,
              t.priority,
              c.name AS customer_name,
              c.email AS customer_email
       FROM tickets t
       JOIN users c ON c.id = t.customer_id
       ${whereClause}
       ORDER BY t.updated_at DESC
       LIMIT $${values.length}`,
      values,
    );

    tickets = rows.map((row) => ({
      id: row.id,
      display_id: `TCK-${row.id}`,
      title: row.title,
      status: row.status,
      priority: row.priority,
      customer_name: user.role === "CUSTOMER" ? undefined : row.customer_name,
    }));
  }

  let kbArticles = [];
  if (canViewKb) {
    const values = [`%${q}%`];
    const visibilityClause =
      kbScope === "VIEW"
        ? "AND a.status = 'PUBLISHED' AND a.visibility = 'PUBLIC'"
        : "";
    values.push(limit);

    const { rows } = await database.query(
      `SELECT a.id::text AS id,
              a.article_id,
              a.title,
              a.summary,
              a.status,
              c.name AS category_name
       FROM kb_articles a
       LEFT JOIN kb_categories c ON c.id = a.category_id
       WHERE (a.title ILIKE $1 OR COALESCE(a.summary, '') ILIKE $1 OR a.article_id ILIKE $1)
         ${visibilityClause}
       ORDER BY a.view_count DESC, a.updated_at DESC
       LIMIT $${values.length}`,
      values,
    );

    kbArticles = rows.map((row) => ({
      id: row.id,
      article_id: row.article_id,
      title: row.title,
      summary: row.summary || "",
      status: row.status,
      category: row.category_name || "General",
    }));
  }

  return {
    query: q,
    groups: {
      tickets,
      kb_articles: kbArticles,
    },
    permissions: {
      can_view_tickets: canViewTickets,
      can_view_kb: canViewKb,
    },
  };
}

export default { globalSearch };
