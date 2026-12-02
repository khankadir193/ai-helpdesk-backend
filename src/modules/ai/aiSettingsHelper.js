import database from "../../config/database.js";
import ApiError from "../../utils/ApiError.js";

export const DEFAULT_AI_RUNTIME_SETTINGS = {
  ai_enabled: true,
  redact_sensitive: true,
  default_tone: "FRIENDLY_PROFESSIONAL",
  draft_mode: "ON_REQUEST",
};

export const TONE_PROMPT_GUIDANCE = {
  FRIENDLY_PROFESSIONAL: "warm, friendly, and professional",
  DIRECT_CONCISE: "direct, concise, and focused on next steps",
  EMPATHETIC_SUPPORTIVE: "empathetic, reassuring, and supportive",
  FORMAL_TECHNICAL: "formal, precise, and technical",
};

/**
 * Load current workspace AI settings safely with fallback defaults.
 *
 * @returns {Promise<{ ai_enabled: boolean, redact_sensitive: boolean, default_tone: string, draft_mode: string }>}
 */
export async function loadRuntimeAiSettings() {
  try {
    const { rows } = await database.query(
      `SELECT ai_enabled, redact_sensitive, default_tone, draft_mode
       FROM ai_settings
       ORDER BY id ASC
       LIMIT 1`,
    );
    if (rows.length > 0) {
      return {
        ai_enabled: Boolean(rows[0].ai_enabled),
        redact_sensitive: Boolean(rows[0].redact_sensitive),
        default_tone: rows[0].default_tone || DEFAULT_AI_RUNTIME_SETTINGS.default_tone,
        draft_mode: rows[0].draft_mode || DEFAULT_AI_RUNTIME_SETTINGS.draft_mode,
      };
    }
  } catch {
    // Fall back cleanly if settings row cannot be read
  }
  return { ...DEFAULT_AI_RUNTIME_SETTINGS };
}

/**
 * Guard that workspace AI features are currently enabled.
 *
 * @param {{ ai_enabled: boolean }} aiSettings
 */
export function assertAiEnabled(aiSettings) {
  if (aiSettings && aiSettings.ai_enabled === false) {
    throw new ApiError(403, "AI assistance is disabled in workspace AI settings.");
  }
}

/**
 * Redact common PII / payment-card patterns before sending text to external
 * AI providers.
 *
 * @param {string} raw
 * @returns {string}
 */
export function redactSensitiveData(raw) {
  if (raw === null || raw === undefined) return "";
  let text = String(raw);
  // Email addresses
  text = text.replace(
    /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi,
    "[REDACTED_EMAIL]",
  );
  // Card-like sequences (13-19 digits optionally separated by spaces or dashes)
  text = text.replace(
    /(?<!\d)(?:\d[ -]?){12,18}\d(?!\d)/g,
    (match) => {
      const digitsOnly = match.replace(/\D/g, "");
      return digitsOnly.length >= 13 && digitsOnly.length <= 19
        ? "[REDACTED_CARD]"
        : match;
    },
  );
  // Phone numbers (international or local formats with 7-15 digits)
  text = text.replace(
    /(?:\+?\d{1,3}[\s.-]?)?(?:\(\d{2,4}\)|\d{2,4})[\s.-]\d{3,4}[\s.-]\d{3,4}\b/g,
    "[REDACTED_PHONE]",
  );
  return text;
}
