/**
 * Team Routes — REST endpoints for team performance, roles matrix,
 * invitations, and member directory.
 */
import express from "express";
import { rateLimit, ipKeyGenerator } from "express-rate-limit";
import authenticate from "../../middleware/authenticate.js";
import authorizePermission from "../../middleware/authorizePermission.js";
import teamController from "./team.controller.js";

const router = express.Router();

const isProduction = process.env.NODE_ENV === "production";
const inviteAcceptRateLimit = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: isProduction ? 15 : 1000,
  standardHeaders: "draft-8",
  legacyHeaders: false,
  keyGenerator: (req) => ipKeyGenerator(req.ip || req.socket?.remoteAddress || "127.0.0.1"),
  message: {
    status: "error",
    message: "Too many invitation requests. Please try again later.",
  },
});

// Public invitation validation & acceptance (before authenticate middleware)
router.get("/invitations/validate", inviteAcceptRateLimit, teamController.validateInvitation);
router.post("/invitations/accept", inviteAcceptRateLimit, teamController.acceptInvitation);

// All remaining team endpoints require authentication
router.use(authenticate);

// 1. Team Performance & CSV Export (governed by the configurable view_reports permission)
router.get(
  "/performance",
  authorizePermission("view_reports"),
  teamController.getPerformance,
);
router.get(
  "/performance/export",
  authorizePermission("view_reports"),
  teamController.exportPerformanceCsv,
);

// 2. Roles & Permissions matrix (read requires VIEW, write requires EDIT on edit_roles_permissions)
router.get(
  "/roles",
  authorizePermission("edit_roles_permissions", "VIEW"),
  teamController.getRoles,
);
router.patch(
  "/roles",
  authorizePermission("edit_roles_permissions", "EDIT"),
  teamController.patchRoles,
);
router.post("/roles/request-change", teamController.requestRoleChange);

// 3. Teams list (governed by member management)
router.get("/teams", authorizePermission("invite_members"), teamController.getTeams);

// 4. Invitations & Invite Options (governed by the configurable
//    invite_members permission; granted non-admin inviters may only invite
//    Support Agents — enforced in the service)
router.get("/invite-options", authorizePermission("invite_members"), teamController.getInviteOptions);
router.post("/invitations", authorizePermission("invite_members"), teamController.createInvitation);
router.post(
  "/invitations/:id/resend",
  authorizePermission("invite_members"),
  teamController.resendInvitation,
);
router.delete(
  "/invitations/:id",
  authorizePermission("invite_members"),
  teamController.revokeInvitation,
);

// 5. Members directory (governed by member management)
router.get("/members", authorizePermission("invite_members"), teamController.listMembers);

export default router;
