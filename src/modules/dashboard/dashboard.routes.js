import express from "express";
import authenticate from "../../middleware/authenticate.js";
import authorizePermission from "../../middleware/authorizePermission.js";
import dashboardController from "./dashboard.controller.js";

const router = express.Router();

// Enforce authentication on all dashboard endpoints
router.use(authenticate);

// GET / - Role-based dashboard data governed by view_tickets permission
router.get(
  "/",
  authorizePermission("view_tickets"),
  dashboardController.getDashboard,
);

export default router;
