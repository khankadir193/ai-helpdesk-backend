import express from "express";
import authenticate from "../../middleware/authenticate.js";
import validate from "../../middleware/validate.js";
import settingsController from "./settings.controller.js";
import authorizePermission from "../../middleware/authorizePermission.js";
import { createRateLimiter } from "../../utils/rateLimiter.js";
import {
  patchWorkspaceSchema,
  patchProfileSchema,
  changePasswordSchema,
  patchTeamSchema,
  patchAiSchema,
  patch2faSchema,
  verify2faSchema,
  disable2faSchema,
} from "./settings.validation.js";

const router = express.Router();

// Rate limiting for password change and 2FA operations
const sensitiveActionRateLimit = createRateLimiter({
  prefix: "settings_sensitive",
  windowMs: 15 * 60 * 1000,
  prodLimit: 10,
  devLimit: 1000,
  message: "Too many attempts, please try again after 15 minutes.",
});

// Rate limiting for AI preview generation
const aiPreviewRateLimit = createRateLimiter({
  prefix: "settings_ai_preview",
  windowMs: 5 * 60 * 1000,
  prodLimit: 30,
  devLimit: 1000,
  message: "Too many AI preview requests. Please try again later.",
});

// All settings routes require authentication
router.use(authenticate);

// ---------------------------------------------------------------------------
// 1. Workspace settings — governed by the configurable
//    billing_security_settings permission (ADMIN value locked to "Allowed").
// ---------------------------------------------------------------------------
router.get(
  "/workspace",
  authorizePermission("billing_security_settings"),
  settingsController.getWorkspace
);
router.get(
  "/workspace/check-url",
  authorizePermission("billing_security_settings"),
  settingsController.checkWorkspaceUrl
);
router.patch(
  "/workspace",
  authorizePermission("billing_security_settings"),
  validate(patchWorkspaceSchema, { disallowEmpty: true }),
  settingsController.patchWorkspace
);

// ---------------------------------------------------------------------------
// 2. Profile settings
// ---------------------------------------------------------------------------
router.get("/profile", settingsController.getProfile);
router.patch(
  "/profile",
  validate(patchProfileSchema, { disallowEmpty: true }),
  settingsController.patchProfile
);
router.post("/profile/avatar", settingsController.uploadAvatar);
router.post(
  "/profile/password",
  sensitiveActionRateLimit,
  validate(changePasswordSchema),
  settingsController.changePassword
);
router.get("/profile/2fa", settingsController.get2fa);
router.post(
  "/profile/2fa/setup",
  sensitiveActionRateLimit,
  settingsController.setup2fa
);
router.post(
  "/profile/2fa/verify",
  sensitiveActionRateLimit,
  validate(verify2faSchema),
  settingsController.verify2fa
);
router.post(
  "/profile/2fa/disable",
  sensitiveActionRateLimit,
  validate(disable2faSchema),
  settingsController.disable2fa
);
router.post(
  "/profile/2fa",
  sensitiveActionRateLimit,
  validate(patch2faSchema),
  settingsController.patch2fa
);

// Sessions
router.get("/sessions", settingsController.getSessions);
router.post("/sessions/revoke-others", settingsController.revokeOtherSessions);

// ---------------------------------------------------------------------------
// 3. Team settings
//    GET allowed when workspace_settings (billing_security_settings) OR
//    member_management (invite_members) is granted (matches the Team tab).
//    PATCH requires workspace_settings (write level).
// ---------------------------------------------------------------------------
router.get(
  "/team",
  authorizePermission(["billing_security_settings", "invite_members"]),
  settingsController.getTeam
);
router.patch(
  "/team",
  authorizePermission("billing_security_settings"),
  validate(patchTeamSchema, { disallowEmpty: true }),
  settingsController.patchTeam
);

// ---------------------------------------------------------------------------
// 4. Notification settings
// ---------------------------------------------------------------------------
router.get("/notifications", settingsController.getNotifications);
router.patch("/notifications", settingsController.patchNotifications);

// ---------------------------------------------------------------------------
// 5. AI settings
//    GET + preview allowed when workspace_settings (billing_security_settings)
//    OR ai_tools is granted (matches the AI tab).
//    PATCH requires workspace_settings (write level).
// ---------------------------------------------------------------------------
router.get(
  "/ai",
  authorizePermission(["billing_security_settings", "ai_tools"]),
  settingsController.getAi
);
router.get(
  "/ai/preview",
  aiPreviewRateLimit,
  authorizePermission(["billing_security_settings", "ai_tools"]),
  settingsController.getAiPreview
);
router.patch(
  "/ai",
  authorizePermission("billing_security_settings"),
  validate(patchAiSchema, { disallowEmpty: true }),
  settingsController.patchAi
);

export default router;

