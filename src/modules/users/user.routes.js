import express from "express";
import authenticate from "../../middleware/authenticate.js";
import authorizePermission from "../../middleware/authorizePermission.js";
import userController from "./user.controller.js";

const router = express.Router();

// Enforce authentication on all user endpoints.
// The current user identity is always resolved fresh from the database by
// the middleware (role is never client-supplied).
router.use(authenticate);

// GET /agents - Active support-agent directory for ticket assignment.
// Governed by the saved assign_reassign_tickets permission.
router.get(
  "/agents",
  authorizePermission("assign_reassign_tickets"),
  userController.listAgents,
);

export default router;
