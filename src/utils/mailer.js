/**
 * Mailer — delivers invitation and password-reset emails.
 *
 * Transports (MAIL_TRANSPORT):
 *   - "console" (dev/test only): prints the email including action link to console.
 *   - "smtp": sends real email through SMTP_HOST / SMTP_PORT / SMTP_USER /
 *     SMTP_PASS using nodemailer.
 *
 * All send helpers resolve cleanly to { sent, mode, error } without throwing,
 * allowing callers to surface truthful delivery status without leaking secrets.
 */
import env from "../config/env.js";

const INVITATION_SUBJECT = "You're invited to join the Help Desk workspace";
const RESET_SUBJECT = "Reset your Help Desk password";

function getBaseUrl() {
  return String(
    env.appUrl || process.env.APP_URL || process.env.FRONTEND_URL || "http://localhost:5173",
  ).replace(/\/+$/, "");
}

function buildInvitationLink(token) {
  return `${getBaseUrl()}/accept-invitation?token=${encodeURIComponent(token)}`;
}

function buildResetLink(token) {
  return `${getBaseUrl()}/reset-password?token=${encodeURIComponent(token)}`;
}

function buildInvitationBodyText({ to, role, team, link, expiresAt }) {
  return [
    "Hi,",
    "",
    "You have been invited to join the Help Desk support workspace.",
    "",
    `Email:   ${to}`,
    `Role:    ${role}`,
    `Team:    ${team}`,
    `Expires: ${expiresAt || "in 7 days"}`,
    "",
    "Accept your invitation:",
    link,
    "",
    "This invitation link expires on the date above. If you did not expect",
    "this email, you can safely ignore it.",
  ].join("\n");
}

function buildResetBodyText({ to, link, expiresAt }) {
  return [
    "Hi,",
    "",
    "We received a request to reset the password for your Help Desk account.",
    "",
    `Account: ${to}`,
    `Expires: ${expiresAt || "in 1 hour"}`,
    "",
    "Reset your password:",
    link,
    "",
    "This link is valid for 1 hour and can only be used once. If you did not",
    "request a password reset, you can safely ignore this email.",
  ].join("\n");
}

function renderHtmlFromText(bodyText, link, ctaLabel) {
  return bodyText
    .split("\n")
    .map((line) =>
      line === link
        ? `<p><a href="${link}">${ctaLabel}</a></p>`
        : `<p style="margin:0">${line.replace(/</g, "&lt;") || "&nbsp;"}</p>`,
    )
    .join("");
}

async function deliverEmail({
  to,
  subject,
  bodyText,
  link,
  ctaLabel,
  consoleTitle,
  expiresAt,
}) {
  const transportMode = String(process.env.MAIL_TRANSPORT || env.mailTransport || "")
    .toLowerCase()
    .trim();

  if (transportMode === "console") {
    const banner = "============================================================";
    console.log(
      "\n" +
        `================ ${consoleTitle} ================\n` +
        `To:      ${to}\n` +
        `Subject: ${subject}\n` +
        `Link:    ${link}\n` +
        `Expires: ${expiresAt || "n/a"}\n` +
        banner,
    );
    return { sent: true, mode: "console", error: null };
  }

  const host = process.env.SMTP_HOST;
  const from = process.env.SMTP_FROM || process.env.MAIL_FROM;

  if (!host || !from) {
    const error =
      "SMTP delivery is not configured (set SMTP_HOST and SMTP_FROM/MAIL_FROM, or set MAIL_TRANSPORT=console for local dev).";
    console.error(`[mailer] ${error}`);
    return { sent: false, mode: "smtp", error };
  }

  try {
    const { default: nodemailer } = await import("nodemailer");
    const transport = nodemailer.createTransport({
      host,
      port: parseInt(process.env.SMTP_PORT, 10) || 587,
      secure: String(process.env.SMTP_SECURE || "").toLowerCase() === "true",
      auth: process.env.SMTP_USER
        ? { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS }
        : undefined,
    });

    await transport.sendMail({
      from,
      to,
      subject,
      text: bodyText,
      html: renderHtmlFromText(bodyText, link, ctaLabel),
    });

    return { sent: true, mode: "smtp", error: null };
  } catch (err) {
    console.error("[mailer] SMTP delivery failed:", err.message);
    return {
      sent: false,
      mode: "smtp",
      error: `Email delivery failed: ${err.message}`,
    };
  }
}

/**
 * Send an invitation email. Resolves to { sent, mode, error }.
 */
export async function sendInvitationEmail({ to, role, team, token, expiresAt }) {
  const link = buildInvitationLink(token);
  const bodyText = buildInvitationBodyText({ to, role, team, link, expiresAt });
  return deliverEmail({
    to,
    subject: INVITATION_SUBJECT,
    bodyText,
    link,
    ctaLabel: "Accept your invitation",
    consoleTitle: "INVITATION EMAIL (dev console transport)",
    expiresAt,
  });
}

/**
 * Send a password reset email. Resolves to { sent, mode, error }.
 */
export async function sendPasswordResetEmail({ to, token, expiresAt }) {
  const link = buildResetLink(token);
  const bodyText = buildResetBodyText({ to, link, expiresAt });
  return deliverEmail({
    to,
    subject: RESET_SUBJECT,
    bodyText,
    link,
    ctaLabel: "Reset your password",
    consoleTitle: "PASSWORD RESET EMAIL (dev console transport)",
    expiresAt,
  });
}
