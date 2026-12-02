import database from "../../config/database.js";
import { sessionPool, sessionStore } from "../../config/session.js";
import permissions from "../../utils/permissions.js";

/**
 * Reset the dynamic RBAC matrix in `team_role_permissions` back to
 * `DEFAULT_PERMISSIONS_CONFIG` and clear the in-memory permissions cache.
 */
export async function resetRbacMatrixDefaults() {
  for (const cfg of permissions.DEFAULT_PERMISSIONS_CONFIG) {
    await database.query(
      `INSERT INTO team_role_permissions (
         permission_id,
         admin_value,
         manager_value,
         agent_value,
         customer_value,
         updated_at
       )
       VALUES ($1, $2, 'Not allowed', $3, $4, NOW())
       ON CONFLICT (permission_id) DO UPDATE SET
         admin_value = EXCLUDED.admin_value,
         manager_value = 'Not allowed',
         agent_value = EXCLUDED.agent_value,
         customer_value = EXCLUDED.customer_value,
         updated_at = NOW()`,
      [
        cfg.id,
        cfg.default_values.ADMIN,
        cfg.default_values.AGENT,
        cfg.default_values.CUSTOMER,
      ],
    );
  }
  permissions.invalidateCache();
}

/**
 * Gracefully shut down the HTTP test server and PostgreSQL pools so `node --test`
 * exits promptly without hanging on keep-alive timers or pool sockets.
 */
export async function closeTestResources(server) {
  if (server && typeof server.close === "function") {
    await new Promise((resolve) => {
      server.close(() => resolve());
      if (typeof server.closeAllConnections === "function") {
        server.closeAllConnections();
      }
    });
  }
  if (typeof sessionStore?.close === "function") {
    await Promise.allSettled([sessionStore.close()]);
  }
  await Promise.allSettled([database.close(), sessionPool.end()]);
}
