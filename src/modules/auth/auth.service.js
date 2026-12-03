import crypto from "node:crypto";
import bcrypt from "bcrypt";
import database from "../../config/database.js";
import ApiError from "../../utils/ApiError.js";
import {
  getUserEffectivePermissions,
  getUserPermissionScopes,
} from "../../utils/permissions.js";
import { verifyAndConsumeRecoveryCode, verifyTotpCode } from "../../utils/totp.js";
import { assertStrongPassword } from "../../utils/passwordPolicy.js";
import { sendPasswordResetEmail } from "../../utils/mailer.js";

/** bcrypt work factor — high enough for security, bounded to stay usable */
const BCRYPT_ROUNDS = 12;

/**
 * Normalise an email address: trim surrounding whitespace and lowercase.
 * @param {string} raw
 * @returns {string}
 */
function normaliseEmail(raw) {
  return raw.trim().toLowerCase();
}

/**
 * Register a new user account.
 *
 * Responsibilities:
 *  - Normalise email (trim + lowercase)
 *  - Pre-check for a duplicate email before hashing to avoid spending bcrypt
 *    work on a request that will be rejected
 *  - Hash the password with bcrypt (work factor 12)
 *  - Insert the user into PostgreSQL
 *  - Retain the DB unique-constraint catch (23505) as a safety net for the
 *    narrow race-condition window between the pre-check SELECT and the INSERT
 *  - Return only public fields; never expose password_hash
 *
 * @param {{ name: string, email: string, password: string }} data
 * @returns {Promise<{ id: string, name: string, email: string, role: string, created_at: Date }>}
 */
async function registerUser({ name, email, password }) {
  const normalisedEmail = normaliseEmail(email);
  assertStrongPassword(password, { email: normalisedEmail, statusCode: 422 });

  // Pre-check: reject duplicate emails before paying the bcrypt cost.
  // Case-insensitive by design because emails are stored pre-normalised
  // (trimmed + lowercased) and the UNIQUE index covers lower(email).
  const { rows: existing } = await database.query(
    "SELECT 1 FROM users WHERE lower(email) = $1",
    [normalisedEmail],
  );

  if (existing.length > 0) {
    throw new ApiError(
      409,
      "Email already exists. Please use a different email.",
    );
  }

  // Hash with bcrypt; work factor of 12 is recommended for current hardware
  const passwordHash = await bcrypt.hash(password, BCRYPT_ROUNDS);

  try {
    const { rows } = await database.query(
      `INSERT INTO users (name, email, password_hash)
       VALUES ($1, $2, $3)
       RETURNING id, name, email, role, created_at`,
      [name.trim(), normalisedEmail, passwordHash],
    );

    return rows[0];
  } catch (error) {
    // PostgreSQL unique-violation error code: 23505
    // Safety net for the race-condition window between the pre-check SELECT
    // and this INSERT. Matches constraint name or detail.
    if (
      error.code === "23505" &&
      (error.constraint === "users_email_unique_ci" ||
        error.detail?.includes("email") ||
        error.constraint?.includes("email"))
    ) {
      throw new ApiError(
        409,
        "Email already exists. Please use a different email.",
      );
    }

    throw error;
  }
}

/**
 * Authenticate a user by email and password.
 *
 * Deliberately uses the same generic error message for both "no such user"
 * and "wrong password" to prevent user-enumeration attacks.
 *
 * @param {{ email: string, password: string }} credentials
 * @returns {Promise<{ id: string, name: string, email: string, role: string }>}
 */
async function loginUser({ email, password }) {
  const normalisedEmail = normaliseEmail(email);

  const { rows } = await database.query(
    `SELECT u.id, u.name, u.email, u.role, u.password_hash, u.is_active,
            COALESCE(up.two_factor_enabled, false) AS two_factor_enabled,
            up.two_factor_secret
     FROM users u
     LEFT JOIN user_profiles up ON up.user_id = u.id
     WHERE lower(u.email) = $1`,
    [normalisedEmail],
  );

  // Always compare even if user not found (prevents timing-based enumeration)
  const DUMMY_HASH =
    "$2b$12$invalidhashpaddingthatislong.enoughxxxxxxxxxxxxxxxxxxxxxx";
  const candidateHash = rows[0]?.password_hash ?? DUMMY_HASH;
  const passwordMatch = await bcrypt.compare(password, candidateHash);

  if (rows.length === 0 || !passwordMatch) {
    throw new ApiError(401, "Invalid email or password.");
  }

  const user = rows[0];

  if (!user.is_active) {
    throw new ApiError(401, "Your account has been deactivated.");
  }

  const twoFactorEnabled = Boolean(
    user.two_factor_enabled &&
      user.two_factor_secret &&
      user.two_factor_secret !== "authenticator-app",
  );

  if (twoFactorEnabled) {
    return {
      id: String(user.id),
      name: user.name,
      email: user.email,
      role: user.role,
      twoFactorEnabled: true,
    };
  }

  const permissions = await getUserEffectivePermissions(user.role);
  const permission_scopes = await getUserPermissionScopes(user.role);

  return {
    id: String(user.id),
    name: user.name,
    email: user.email,
    role: user.role,
    twoFactorEnabled: false,
    permissions,
    permission_scopes,
  };
}

/**
 * Complete login step 2 for 2FA-enabled accounts using either a TOTP code
 * or a single-use recovery code.
 */
async function verifyLogin2fa(userId, code) {
  const client = await database.connect();
  let usedRecoveryCode = false;
  let recoveryCodesRemaining = 0;

  try {
    await client.query("BEGIN");

    const { rows } = await client.query(
      `SELECT u.id, u.is_active,
              up.two_factor_enabled, up.two_factor_secret, up.two_factor_recovery_codes
       FROM users u
       LEFT JOIN user_profiles up ON up.user_id = u.id
       WHERE u.id = $1
       FOR UPDATE OF u`,
      [userId],
    );

    if (rows.length === 0 || !rows[0].is_active) {
      throw new ApiError(401, "Authentication session expired. Please sign in again.");
    }

    const row = rows[0];
    if (!row.two_factor_enabled || !row.two_factor_secret) {
      throw new ApiError(400, "Two-factor authentication is not active for this account.");
    }

    const recoveryList = Array.isArray(row.two_factor_recovery_codes)
      ? row.two_factor_recovery_codes
      : [];

    if (verifyTotpCode(row.two_factor_secret, code)) {
      recoveryCodesRemaining = recoveryList.length;
    } else {
      const recoveryCheck = verifyAndConsumeRecoveryCode(code, recoveryList);
      if (!recoveryCheck.valid) {
        throw new ApiError(401, "Invalid verification or recovery code.");
      }
      usedRecoveryCode = true;
      recoveryCodesRemaining = recoveryCheck.remainingHashes.length;
      await client.query(
        `UPDATE user_profiles
         SET two_factor_recovery_codes = $1::jsonb, updated_at = now()
         WHERE user_id = $2`,
        [JSON.stringify(recoveryCheck.remainingHashes), userId],
      );
    }

    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
  }

  const user = await getUserById(userId);
  return {
    user,
    used_recovery_code: usedRecoveryCode,
    recovery_codes_remaining: recoveryCodesRemaining,
  };
}

/**
 * Get the safe public profile of a user by ID.
 * Used by the /me endpoint after session authentication.
 *
 * @param {string|number} userId
 * @returns {Promise<{ id: string, name: string, email: string, role: string, created_at: Date, permissions: object, permission_scopes: object }>}
 */
async function getUserById(userId) {
  const { rows } = await database.query(
    "SELECT id, name, email, role, created_at FROM users WHERE id = $1",
    [userId],
  );

  if (rows.length === 0) {
    throw new ApiError(404, "User not found.");
  }

  const user = rows[0];
  const permissions = await getUserEffectivePermissions(user.role);
  const permission_scopes = await getUserPermissionScopes(user.role);

  return {
    id: String(user.id),
    name: user.name,
    email: user.email,
    role: user.role,
    created_at: user.created_at,
    permissions,
    permission_scopes,
  };
}

function hashResetToken(rawToken) {
  return crypto
    .createHash("sha256")
    .update(String(rawToken || ""))
    .digest("hex");
}

const RESET_TOKEN_TTL_MS = 60 * 60 * 1000; // 1 hour

/**
 * Request a password reset link. Always resolves cleanly without exposing
 * whether the target account exists (anti-enumeration).
 */
async function requestPasswordReset({ email }) {
  const normalisedEmail = normaliseEmail(email);
  const { rows } = await database.query(
    `SELECT id, email, is_active
     FROM users
     WHERE lower(email) = $1
     LIMIT 1`,
    [normalisedEmail],
  );

  const user = rows[0];
  if (!user || user.is_active === false) {
    return {
      message:
        "If an account with that email exists, a password reset link has been sent.",
    };
  }

  const rawToken = crypto.randomBytes(32).toString("hex");
  const tokenHash = hashResetToken(rawToken);
  const expiresAt = new Date(Date.now() + RESET_TOKEN_TTL_MS);

  const client = await database.connect();
  try {
    await client.query("BEGIN");
    await client.query(
      `UPDATE password_reset_tokens
       SET used_at = NOW()
       WHERE user_id = $1 AND used_at IS NULL`,
      [user.id],
    );
    await client.query(
      `INSERT INTO password_reset_tokens (user_id, token_hash, expires_at)
       VALUES ($1, $2, $3)`,
      [user.id, tokenHash, expiresAt.toISOString()],
    );
    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
  }

  const delivery = await sendPasswordResetEmail({
    to: user.email,
    token: rawToken,
    expiresAt: expiresAt.toISOString(),
  });
  if (!delivery.sent && delivery.error) {
    console.error("[auth] password reset email failed:", delivery.error);
  }

  return {
    message:
      "If an account with that email exists, a password reset link has been sent.",
  };
}

/**
 * Complete a password reset using a single-use, 1-hour SHA-256 hashed token,
 * then invalidate all active sessions for that user.
 */
async function resetPassword({ token, password }) {
  const cleanToken = String(token || "").trim();
  if (!cleanToken) {
    throw new ApiError(400, "Reset token is missing or invalid.");
  }

  assertStrongPassword(password, { statusCode: 422 });
  const tokenHash = hashResetToken(cleanToken);

  const client = await database.connect();
  try {
    await client.query("BEGIN");

    const { rows } = await client.query(
      `SELECT prt.id AS reset_id,
              prt.user_id,
              prt.expires_at,
              prt.used_at,
              u.email,
              u.is_active
       FROM password_reset_tokens prt
       JOIN users u ON u.id = prt.user_id
       WHERE prt.token_hash = $1
       FOR UPDATE OF prt`,
      [tokenHash],
    );

    if (rows.length === 0) {
      throw new ApiError(400, "This password reset link is invalid or has expired.");
    }

    const row = rows[0];
    if (row.used_at) {
      throw new ApiError(400, "This password reset link has already been used.");
    }
    if (new Date(row.expires_at) <= new Date()) {
      throw new ApiError(
        400,
        "This password reset link has expired. Please request a new one.",
      );
    }
    if (row.is_active === false) {
      throw new ApiError(400, "This account is deactivated.");
    }

    assertStrongPassword(password, { email: row.email, statusCode: 422 });

    const passwordHash = await bcrypt.hash(password, BCRYPT_ROUNDS);

    await client.query(
      "UPDATE users SET password_hash = $1, updated_at = NOW() WHERE id = $2",
      [passwordHash, row.user_id],
    );

    await client.query(
      `UPDATE password_reset_tokens
       SET used_at = NOW()
       WHERE user_id = $1 AND used_at IS NULL`,
      [row.user_id],
    );

    await client.query(
      `INSERT INTO user_profiles (user_id, password_changed_at, updated_at)
       VALUES ($1, NOW(), NOW())
       ON CONFLICT (user_id)
       DO UPDATE SET password_changed_at = NOW(), updated_at = NOW()`,
      [row.user_id],
    );

    // Invalidate every active session belonging to this user
    await client.query(
      "DELETE FROM session WHERE sess->>'userId' = $1",
      [String(row.user_id)],
    );

    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
  }

  return {
    message:
      "Password has been reset successfully. Please sign in with your new password.",
  };
}

export default {
  registerUser,
  loginUser,
  verifyLogin2fa,
  getUserById,
  requestPasswordReset,
  resetPassword,
};
