/**
 * Validation schemas and input helpers for the Team module.
 */
import ApiError from "../../utils/ApiError.js";
import { PERMISSION_IDS, PERMISSION_OPTIONS } from "../../utils/permissions.js";

const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export const VALID_ROLES = ["ADMIN", "AGENT"];

/**
 * Validate email string format.
 */
export function validateEmail(email) {
  if (!email || typeof email !== "string") {
    throw new ApiError(400, "Work email is required.");
  }
  const trimmed = email.trim().toLowerCase();
  if (!EMAIL_REGEX.test(trimmed)) {
    throw new ApiError(400, "Please enter a valid work email address.");
  }
  return trimmed;
}

/**
 * Validate invitation creation payload.
 */
export function validateInvitePayload(body = {}) {
  const email = validateEmail(body?.email);

  const role = body?.role ? String(body.role).toUpperCase().trim() : "AGENT";
  if (!VALID_ROLES.includes(role)) {
    throw new ApiError(400, "Invalid role selected. Must be Admin or Support Agent.");
  }

  const team = body?.team ? String(body.team).trim() : "General support";
  if (!team || team.length > 100) {
    throw new ApiError(400, "Team name is required and must be under 100 characters.");
  }

  const resendIfPending =
    body?.resendIfPending === true || body?.resend_if_pending === true;

  return { email, role, team, resendIfPending };
}

/**
 * Validate request-access change payload.
 */
export function validateRequestChangePayload(body) {
  if (!body.reason || typeof body.reason !== "string" || body.reason.trim().length < 5) {
    throw new ApiError(400, "Please provide a reason with at least 5 characters explaining your access request.");
  }
  const requestedRole = body.requested_role ? String(body.requested_role).toUpperCase().trim() : "ADMIN";
  return {
    reason: body.reason.trim(),
    requested_role: requestedRole,
  };
}

/**
 * Validate roles matrix update payload.
 *
 * Role values are optional — the service keeps the stored value (or the
 * catalog default) for anything omitted, so a partial payload can never
 * wipe an existing configuration. The ADMIN value is locked server-side
 * (team.service.updateRolesAndPermissions rejects changes with 422).
 */
export function validateUpdateRolesPayload(body) {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw new ApiError(400, "Request body must be a valid JSON object.");
  }

  // Reject unknown root-level keys
  for (const key of Object.keys(body)) {
    if (key !== "permissions") {
      throw new ApiError(422, `Unknown property "${key}" in request body.`);
    }
  }

  if (!body.permissions || !Array.isArray(body.permissions)) {
    throw new ApiError(400, "Permissions array is required.");
  }

  const ALLOWED_ITEM_KEYS = new Set([
    "id",
    "name",
    "values",
    "admin_value",
    "agent_value",
    "customer_value",
    "oldValues",
  ]);
  const ALLOWED_ROLES = new Set(["ADMIN", "AGENT", "CUSTOMER"]);

  const sanitized = body.permissions.map((p) => {
    if (!p || typeof p !== "object" || Array.isArray(p)) {
      throw new ApiError(400, "Each permission entry must be an object.");
    }

    // Reject unknown keys inside permission item
    for (const key of Object.keys(p)) {
      if (!ALLOWED_ITEM_KEYS.has(key)) {
        throw new ApiError(422, `Unknown property "${key}" in permission object.`);
      }
    }

    if (!p.id || typeof p.id !== "string") {
      throw new ApiError(400, "Each permission must have a valid string id.");
    }
    const id = p.id.trim();
    if (!PERMISSION_IDS.includes(id)) {
      throw new ApiError(422, `Unknown permission "${id}".`);
    }

    // Check role keys inside `values` if present
    if (p.values && typeof p.values === "object" && !Array.isArray(p.values)) {
      for (const roleKey of Object.keys(p.values)) {
        if (!ALLOWED_ROLES.has(roleKey)) {
          throw new ApiError(422, `Unknown role "${roleKey}".`);
        }
      }
    }

    const adminValue = p.values?.ADMIN ?? p.admin_value;
    const agentValue = p.values?.AGENT ?? p.agent_value;
    const customerValue = p.values?.CUSTOMER ?? p.customer_value;

    const allowedOpts = PERMISSION_OPTIONS[id] || [];

    // Validate value enums per role
    for (const [roleLabel, roleVal] of [
      ["ADMIN", adminValue],
      ["AGENT", agentValue],
      ["CUSTOMER", customerValue],
    ]) {
      if (roleVal !== undefined && roleVal !== null) {
        if (typeof roleVal !== "string" || roleVal.trim().length === 0) {
          throw new ApiError(
            422,
            `Invalid value "${roleVal}" for permission "${id}" (${roleLabel}).`,
          );
        }
        if (roleLabel !== "ADMIN" && !allowedOpts.includes(roleVal.trim())) {
          throw new ApiError(
            422,
            `Invalid value "${roleVal}" for permission "${id}" (${roleLabel}).`,
          );
        }
      }
    }

    return {
      id,
      admin_value: adminValue,
      agent_value: agentValue,
      customer_value: customerValue,
    };
  });

  return sanitized;
}

/**
 * Validate invitation acceptance payload (`POST /team/invitations/accept`).
 */
export function validateAcceptInvitationPayload(body) {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw new ApiError(400, "Request body must be a valid JSON object.");
  }

  const allowedKeys = new Set(["token", "name", "password"]);
  for (const key of Object.keys(body)) {
    if (!allowedKeys.has(key)) {
      throw new ApiError(422, `Unknown property "${key}" in request body.`);
    }
  }

  const token = typeof body.token === "string" ? body.token.trim() : "";
  if (!token) {
    throw new ApiError(400, "Invitation token is required.");
  }

  const name = typeof body.name === "string" ? body.name.trim() : "";
  if (!name || name.length > 100) {
    throw new ApiError(422, "Full name is required (1-100 characters).");
  }

  const password = typeof body.password === "string" ? body.password : "";
  if (password.length < 8 || password.length > 72) {
    throw new ApiError(422, "Password must be between 8 and 72 characters.");
  }

  return { token, name, password };
}
