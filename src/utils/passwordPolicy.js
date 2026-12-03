import ApiError from "./ApiError.js";

const COMMON_PASSWORDS = new Set([
  "12345678",
  "123456789",
  "1234567890",
  "00000000",
  "11111111",
  "12341234",
  "password",
  "password1",
  "password123",
  "passw0rd",
  "p@ssword",
  "p@ssw0rd",
  "qwerty12",
  "qwerty123",
  "qwertyui",
  "qwertyuiop",
  "letmein1",
  "welcome1",
  "welcome123",
  "admin123",
  "admin1234",
  "administrator",
  "changeme",
  "iloveyou",
  "abc12345",
  "monkey12",
  "dragon12",
  "football",
  "baseball",
  "sunshine",
  "princess",
  "trustno1",
  "helpdesk",
  "helpdesk123",
]);

/**
 * Enforce length bounds (8-72 chars for bcrypt) and reject commonly
 * breached/trivial passwords and passwords matching the user's email.
 */
export function assertStrongPassword(
  password,
  { email = null, statusCode = 422 } = {},
) {
  if (typeof password !== "string" || password.length < 8 || password.length > 72) {
    throw new ApiError(statusCode, "Password must be between 8 and 72 characters.");
  }

  const trimmedLower = password.trim().toLowerCase();

  if (COMMON_PASSWORDS.has(trimmedLower)) {
    throw new ApiError(
      statusCode,
      "Please choose a stronger password; common passwords are not allowed.",
    );
  }

  if (/^(.)\1+$/.test(password)) {
    throw new ApiError(
      statusCode,
      "Please choose a stronger password without repeating a single character.",
    );
  }

  if (email && typeof email === "string") {
    const normalizedEmail = email.trim().toLowerCase();
    const localPart = normalizedEmail.split("@")[0];
    if (
      trimmedLower === normalizedEmail ||
      (localPart && localPart.length >= 4 && trimmedLower === localPart)
    ) {
      throw new ApiError(
        statusCode,
        "Password must not match your email address.",
      );
    }
  }
}
