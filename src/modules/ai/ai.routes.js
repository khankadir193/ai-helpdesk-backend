import express from "express";
import authenticate from "../../middleware/authenticate.js";
import authorizePermission from "../../middleware/authorizePermission.js";
import { createRateLimiter } from "../../utils/rateLimiter.js";
import aiController from "./ai.controller.js";
import { validateTicketId } from "../tickets/ticket.validation.js";

const aiRateLimit = createRateLimiter({
  prefix: "ai",
  windowMs: 5 * 60 * 1000,
  prodLimit: 30,
  devLimit: 1000,
  message: "Too many AI requests. Please try again later.",
});

const router = express.Router();

// Enforce authentication on all AI endpoints
router.use(authenticate);

// GET /ai/health - AI service health and readiness check
router.get("/ai/health", aiController.checkAiHealth);

// POST /:id/ai/classify - AI ticket classification, governed by the
// configurable "AI tools" permission (ownership scoping enforced in the
// service)
router.post(
  "/:id/ai/classify",
  aiRateLimit,
  authorizePermission("ai_tools"),
  validateTicketId,
  aiController.classifyTicket,
);

// POST /:id/ai/priority - AI priority suggestion, governed by the
// configurable "AI tools" permission (ownership scoping enforced in the
// service). The ticket's priority is never modified automatically; applying
// the suggestion is a human action.
router.post(
  "/:id/ai/priority",
  aiRateLimit,
  authorizePermission("ai_tools"),
  validateTicketId,
  aiController.suggestPriority,
);

// POST /:id/ai/reply-draft - AI reply draft for support agents, governed by
// the configurable "AI tools" permission (ownership scoping enforced in the
// service). Draft only: the suggestion is stored as pending review; nothing
// is sent and no comment is created until the agent explicitly posts one.
// The ticket is never modified automatically.
router.post(
  "/:id/ai/reply-draft",
  aiRateLimit,
  authorizePermission("ai_tools"),
  validateTicketId,
  aiController.generateReplyDraft,
);

// POST /:id/ai/summary - AI conversation summary for support agents,
// governed by the configurable "AI tools" permission (ownership scoping
// enforced in the service). Summary only: the suggestion is stored as
// pending; the ticket's status, priority, and category are never modified
// automatically and no comment is created.
router.post(
  "/:id/ai/summary",
  aiRateLimit,
  authorizePermission("ai_tools"),
  validateTicketId,
  aiController.generateSummary,
);

export default router;
