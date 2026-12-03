import authService from "./auth.service.js";
import asyncHandler from "../../utils/asyncHandler.js";
import ApiError from "../../utils/ApiError.js";
import env from "../../config/env.js";

/**
 * POST /api/v1/auth/register
 *
 * Request body (validated upstream by the `validate` middleware):
 *   { name: string, email: string, password: string }
 *
 * Response 201:
 *   { status: "success", data: { user: { id, name, email, role, created_at } } }
 */
const register = asyncHandler(async (req, res) => {
  const { name, email, password } = req.body;

  const user = await authService.registerUser({ name, email, password });

  res.status(201).json({
    status: "success",
    data: { user },
  });
});

/**
 * POST /api/v1/auth/login
 *
 * Request body (validated upstream by the `validate` middleware):
 *   { email: string, password: string }
 *
 * On success:
 *  1. Verifies credentials against the database.
 *  2. Regenerates the session ID to prevent session fixation.
 *  3. Stores only { userId, role } in the session — never the password.
 *  4. Returns the safe user profile.
 *
 * Response 200:
 *   { status: "success", data: { user: { id, name, email, role } } }
 */
function extractClientIp(req) {
  const raw = req.ip || req.socket?.remoteAddress || "";
  return String(raw).replace(/^::ffff:/, "").trim() || "Unknown";
}

function attachSessionMetadata(req, user) {
  req.session.userId = user.id;
  req.session.role = user.role;
  req.session.userAgent = req.get("user-agent") || "";
  req.session.ipAddress = extractClientIp(req);
  req.session.lastActiveAt = new Date().toISOString();
}

const login = asyncHandler(async (req, res) => {
  const { email, password } = req.body;

  const result = await authService.loginUser({ email, password });

  // Regenerate session ID before writing anything to it.
  // This prevents session fixation: an attacker who set a session cookie
  // before login cannot use that same cookie after authentication.
  await new Promise((resolve, reject) => {
    req.session.regenerate((err) => (err ? reject(err) : resolve()));
  });

  if (result.twoFactorEnabled) {
    req.session.pending2faUserId = result.id;
    req.session.pending2faStartedAt = Date.now();
    await new Promise((resolve, reject) => {
      req.session.save((err) => (err ? reject(err) : resolve()));
    });

    return res.status(200).json({
      status: "success",
      data: {
        requires_2fa: true,
        method: "totp",
      },
    });
  }

  const user = { ...result };
  delete user.twoFactorEnabled;
  attachSessionMetadata(req, user);

  // Persist the session before sending the response so the cookie is always
  // backed by a stored session when the client receives it.
  await new Promise((resolve, reject) => {
    req.session.save((err) => (err ? reject(err) : resolve()));
  });

  return res.status(200).json({
    status: "success",
    data: { user },
  });
});

/**
 * POST /api/v1/auth/login/2fa
 * Verify a TOTP or single-use recovery code for a pending login session.
 */
const login2fa = asyncHandler(async (req, res) => {
  const pendingUserId = req.session?.pending2faUserId;
  const startedAt = Number(req.session?.pending2faStartedAt || 0);
  const TWO_FA_CHALLENGE_TTL_MS = 10 * 60 * 1000;

  if (!pendingUserId || Date.now() - startedAt > TWO_FA_CHALLENGE_TTL_MS) {
    throw new ApiError(401, "Two-factor challenge expired. Please sign in again.");
  }

  const { user, used_recovery_code, recovery_codes_remaining } =
    await authService.verifyLogin2fa(pendingUserId, req.body.code);

  await new Promise((resolve, reject) => {
    req.session.regenerate((err) => (err ? reject(err) : resolve()));
  });

  attachSessionMetadata(req, user);

  await new Promise((resolve, reject) => {
    req.session.save((err) => (err ? reject(err) : resolve()));
  });

  return res.status(200).json({
    status: "success",
    data: {
      user,
      used_recovery_code,
      recovery_codes_remaining,
    },
  });
});

/**
 * GET /api/v1/auth/me
 *
 * Returns the authenticated user's safe profile.
 * Requires the `authenticate` middleware to run first (sets `req.user`).
 *
 * Response 200:
 *   { status: "success", data: { user: { id, name, email, role, created_at } } }
 */
const me = asyncHandler(async (req, res) => {
  // Always resolve fresh profile and effective permissions
  const user = await authService.getUserById(req.user.id);

  res.status(200).json({
    status: "success",
    data: { user },
  });
});

/**
 * POST /api/v1/auth/logout
 *
 * Destroys the server-side session and clears the session cookie.
 * The cookie options (name, path, sameSite, secure) must mirror those used
 * when the cookie was originally set (in session.js) so the browser removes it.
 *
 * Safe to call on an already-logged-out session (idempotent).
 *
 * Response 200:
 *   { status: "success", message: "Logged out successfully." }
 */
const logout = asyncHandler(async (req, res) => {
  if (!req.session) {
    // No session at all — already logged out
    return res
      .status(200)
      .json({ status: "success", message: "Logged out successfully." });
  }

  await new Promise((resolve, reject) => {
    req.session.destroy((err) => (err ? reject(new ApiError(500, "Could not end your session. Please try again.")) : resolve()));
  });

  // Clear the cookie on the client side. Mirror name, path, secure, sameSite,
  // and partitioned from session config so browsers remove it reliably.
  res.clearCookie("helpdesk.sid", {
    httpOnly: true,
    secure: env.isProduction,
    sameSite: env.isProduction ? "none" : "lax",
    partitioned: env.isProduction,
    path: "/",
  });

  res.status(200).json({
    status: "success",
    message: "Logged out successfully.",
  });
});

const forgotPassword = asyncHandler(async (req, res) => {
  const result = await authService.requestPasswordReset({
    email: req.body.email,
  });
  res.status(200).json({
    status: "success",
    message: result.message,
  });
});

const resetPassword = asyncHandler(async (req, res) => {
  const result = await authService.resetPassword({
    token: req.body.token,
    password: req.body.password,
  });
  res.status(200).json({
    status: "success",
    message: result.message,
  });
});

export default {
  register,
  login,
  login2fa,
  me,
  logout,
  forgotPassword,
  resetPassword,
};
