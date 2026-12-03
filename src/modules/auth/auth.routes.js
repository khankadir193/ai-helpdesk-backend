import express from "express";
import validate from "../../middleware/validate.js";
import authenticate from "../../middleware/authenticate.js";
import { createRateLimiter } from "../../utils/rateLimiter.js";
import { getCsrfTokenHandler } from "../../middleware/csrfProtection.js";
import authController from "./auth.controller.js";

const router = express.Router();

// ---------------------------------------------------------------------------
// Rate limiting (shared PostgreSQL store across restarts/instances)
// ---------------------------------------------------------------------------
const authRateLimit = createRateLimiter({
  prefix: "auth",
  windowMs: 15 * 60 * 1000,
  prodLimit: 10,
  devLimit: 1000,
  message: "Too many requests from this IP, please try again after 15 minutes.",
});

// ---------------------------------------------------------------------------
// Validation schemas
// ---------------------------------------------------------------------------

/**
 * Schema for POST /register.
 *
 * Constraints:
 *  - name    : 1–100 chars (VARCHAR(100) in DB). Whitespace-only is rejected.
 *  - email   : basic RFC-5322-ish format check; max 254 chars (RFC 5321 limit)
 *  - password: 8–72 chars (72 is bcrypt's effective input limit)
 *
 * Privileged roles are NOT accepted as input — role is always defaulted to
 * 'CUSTOMER' inside the DB DEFAULT and the service layer.
 */
const registerSchema = {
  name: {
    type: "string",
    required: true,
    minLength: 1,
    maxLength: 100,
  },
  email: {
    type: "string",
    required: true,
    maxLength: 254,
    // Minimal sanity check: something@something.something
    pattern: /^[^\s@]+@[^\s@]+\.[^\s@]+$/,
    message: "email must be a valid email address",
  },
  password: {
    type: "string",
    required: true,
    minLength: 8,
    // 72 bytes is bcrypt's hard input limit; cap at 72 chars (ASCII-safe limit)
    maxLength: 72,
    maxLengthMessage: "password must be at most 72 characters (bcrypt limit)",
  },
};

/**
 * Schema for POST /login.
 *
 * We intentionally do NOT enforce password complexity here to avoid leaking
 * whether a given password format could ever be valid for this account.
 * The service layer will reject bad credentials with a generic message.
 */
const loginSchema = {
  email: {
    type: "string",
    required: true,
    maxLength: 254,
    pattern: /^[^\s@]+@[^\s@]+\.[^\s@]+$/,
    message: "email must be a valid email address",
  },
  password: {
    type: "string",
    required: true,
    minLength: 1,
    maxLength: 72,
  },
};

// ---------------------------------------------------------------------------
// Routes
// ---------------------------------------------------------------------------

const login2faSchema = {
  code: {
    type: "string",
    required: true,
    minLength: 4,
    maxLength: 32,
  },
};

const forgotPasswordSchema = {
  email: {
    type: "string",
    required: true,
    maxLength: 254,
    pattern: /^[^\s@]+@[^\s@]+\.[^\s@]+$/,
    message: "email must be a valid email address",
  },
};

const resetPasswordSchema = {
  token: {
    type: "string",
    required: true,
    minLength: 32,
    maxLength: 256,
    message: "reset token is invalid or missing",
  },
  password: registerSchema.password,
};

/** POST /api/v1/auth/register */
router.post(
  "/register",
  authRateLimit,
  validate(registerSchema),
  authController.register,
);

/** POST /api/v1/auth/login */
router.post(
  "/login",
  authRateLimit,
  validate(loginSchema),
  authController.login,
);

/** POST /api/v1/auth/login/2fa */
router.post(
  "/login/2fa",
  authRateLimit,
  validate(login2faSchema),
  authController.login2fa,
);

/** POST /api/v1/auth/forgot-password */
router.post(
  "/forgot-password",
  authRateLimit,
  validate(forgotPasswordSchema),
  authController.forgotPassword,
);

/** POST /api/v1/auth/reset-password */
router.post(
  "/reset-password",
  authRateLimit,
  validate(resetPasswordSchema),
  authController.resetPassword,
);

/**
 * GET /api/v1/auth/csrf-token
 * Issues double-submit CSRF cookie + token for state-changing requests.
 */
router.get("/csrf-token", getCsrfTokenHandler);

/**
 * GET /api/v1/auth/me
 * Returns the currently authenticated user's safe profile.
 * Requires a valid session cookie.
 */
router.get("/me", authenticate, authController.me);

/**
 * POST /api/v1/auth/logout
 * Destroys the server-side session and clears the session cookie.
 * Requires a valid session; returns 200 even if already logged out.
 */
router.post("/logout", authController.logout);

export default router;
