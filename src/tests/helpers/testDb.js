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

export function parseSetCookieValues(response) {
  const raw =
    typeof response.headers.getSetCookie === "function"
      ? response.headers.getSetCookie()
      : [response.headers.get("set-cookie")].filter(Boolean);
  const map = {};
  for (const header of raw) {
    const firstPair = header.split(";")[0];
    const eq = firstPair.indexOf("=");
    if (eq > 0) {
      map[firstPair.slice(0, eq).trim()] = firstPair.slice(eq + 1).trim();
    }
  }
  return map;
}

export function parseCookieString(cookieHeader = "") {
  const map = {};
  for (const part of String(cookieHeader).split(";")) {
    const eq = part.indexOf("=");
    if (eq > 0) {
      map[part.slice(0, eq).trim()] = part.slice(eq + 1).trim();
    }
  }
  return map;
}

export function buildCookieHeader(cookieMap) {
  return Object.entries(cookieMap)
    .filter(([, val]) => Boolean(val))
    .map(([k, v]) => `${k}=${v}`)
    .join("; ");
}

export async function fetchCsrfContext(baseUrl, existingCookie = "") {
  const origin = new URL(baseUrl).origin;
  const headers = existingCookie ? { Cookie: existingCookie } : {};
  const res = await fetch(`${origin}/api/v1/auth/csrf-token`, { headers });
  const body = await res.json();
  const parsed = parseSetCookieValues(res);
  const csrfToken = body?.data?.csrfToken || parsed["helpdesk.csrf"];
  const merged = {
    ...parseCookieString(existingCookie),
    ...parsed,
  };
  if (csrfToken && !merged["helpdesk.csrf"]) {
    merged["helpdesk.csrf"] = csrfToken;
  }
  return {
    csrfToken,
    cookie: buildCookieHeader(merged),
  };
}

/**
 * Drop-in test fetch wrapper that attaches double-submit CSRF cookie + header
 * on mutating HTTP methods (reusing `helpdesk.csrf` from existing Cookie header
 * when already present).
 */
export async function csrfFetch(url, options = {}) {
  const method = String(options.method || "GET").toUpperCase();
  if (method === "GET" || method === "HEAD" || method === "OPTIONS") {
    return fetch(url, options);
  }

  const headers = { ...(options.headers || {}) };
  const cookieHeader = headers.Cookie || headers.cookie || "";
  const cookieMap = parseCookieString(cookieHeader);

  let csrfToken = cookieMap["helpdesk.csrf"];
  let finalCookie = cookieHeader;

  if (!csrfToken) {
    const ctx = await fetchCsrfContext(url, cookieHeader);
    csrfToken = ctx.csrfToken;
    finalCookie = ctx.cookie;
  }

  if (finalCookie) {
    delete headers.cookie;
    headers.Cookie = finalCookie;
  }
  if (csrfToken && !headers["X-CSRF-Token"] && !headers["x-csrf-token"]) {
    headers["X-CSRF-Token"] = csrfToken;
  }

  return fetch(url, {
    ...options,
    headers,
  });
}
