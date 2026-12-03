import crypto from "node:crypto";
import env from "../config/env.js";
import ApiError from "../utils/ApiError.js";

export const CSRF_COOKIE_NAME = "helpdesk.csrf";
const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

function getCsrfCookieOptions() {
  return {
    httpOnly: false,
    secure: env.isProduction,
    sameSite: env.isProduction ? "none" : "lax",
    partitioned: env.isProduction,
    path: "/",
    maxAge: 24 * 60 * 60 * 1000,
  };
}

/**
 * Parse HTTP Cookie header into a key -> value map.
 */
export function parseCookies(cookieHeader) {
  const cookies = {};
  if (!cookieHeader || typeof cookieHeader !== "string") {
    return cookies;
  }
  for (const part of cookieHeader.split(";")) {
    const separatorIdx = part.indexOf("=");
    if (separatorIdx === -1) continue;
    const key = part.slice(0, separatorIdx).trim();
    const rawValue = part.slice(separatorIdx + 1).trim();
    if (!key) continue;
    try {
      cookies[key] = decodeURIComponent(rawValue);
    } catch {
      cookies[key] = rawValue;
    }
  }
  return cookies;
}

function generateCsrfToken() {
  return crypto.randomBytes(32).toString("hex");
}

function timingSafeMatch(a, b) {
  if (typeof a !== "string" || typeof b !== "string" || !a || !b) {
    return false;
  }
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  if (bufA.length !== bufB.length) {
    return false;
  }
  return crypto.timingSafeEqual(bufA, bufB);
}

function extractRequestOrigin(req) {
  const originHeader = req.get("origin");
  if (originHeader !== undefined) {
    return originHeader.trim().replace(/\/+$/, "");
  }
  const refererHeader = req.get("referer");
  if (!refererHeader) {
    return null;
  }
  try {
    return new URL(refererHeader).origin.replace(/\/+$/, "");
  } catch {
    return "invalid-referer";
  }
}

/**
 * GET /api/v1/auth/csrf-token
 *
 * Issues (or reuses) the double-submit CSRF cookie and returns the token in
 * JSON/header so cross-origin SPAs (Vercel -> Render) can include X-CSRF-Token
 * without reading third-party cookies from document.cookie.
 */
export function getCsrfTokenHandler(req, res) {
  const cookies = parseCookies(req.headers.cookie);
  const existing = cookies[CSRF_COOKIE_NAME];
  const csrfToken =
    typeof existing === "string" && /^[a-f0-9]{64}$/i.test(existing)
      ? existing
      : generateCsrfToken();

  res.cookie(CSRF_COOKIE_NAME, csrfToken, getCsrfCookieOptions());
  res.setHeader("X-CSRF-Token", csrfToken);

  res.status(200).json({
    status: "success",
    data: { csrfToken },
  });
}

/**
 * Double-submit cookie + strict Origin/Referer CSRF verification for all
 * state-changing HTTP methods (POST, PATCH, PUT, DELETE).
 */
export function csrfMiddleware(req, _res, next) {
  if (SAFE_METHODS.has(req.method.toUpperCase())) {
    return next();
  }

  const requestOrigin = extractRequestOrigin(req);
  if (requestOrigin !== null) {
    if (!env.corsOrigins.includes(requestOrigin)) {
      return next(new ApiError(403, "Untrusted request origin."));
    }
  }

  const cookies = parseCookies(req.headers.cookie);
  const cookieToken = cookies[CSRF_COOKIE_NAME];
  const headerToken = req.get("x-csrf-token");

  if (!timingSafeMatch(cookieToken, headerToken)) {
    return next(new ApiError(403, "Invalid or missing CSRF token."));
  }

  return next();
}
