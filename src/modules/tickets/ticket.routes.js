import express from "express";
import authenticate from "../../middleware/authenticate.js";
import authorizePermission from "../../middleware/authorizePermission.js";
import validate from "../../middleware/validate.js";
import ticketController from "./ticket.controller.js";
import {
  createTicketSchema,
  createTicketOptions,
  updateTicketSchema,
  updateTicketOptions,
  updateStatusSchema,
  updateStatusOptions,
  updateAssignmentSchema,
  updateAssignmentOptions,
  submitRatingSchema,
  submitRatingOptions,
  addAttachmentsSchema,
  addAttachmentsOptions,
  validateTicketId,
} from "./ticket.validation.js";

const router = express.Router();

// Enforce authentication on all ticket endpoints
router.use(authenticate);

// Middleware to authorize ticket creation governed strictly by the saved matrix
const authorizeTicketCreation = authorizePermission("create_tickets");

// 1. Static and collection-level endpoints (MUST be defined before /:id)

// GET /export - Export tickets matching filters to RFC 4180 CSV
router.get(
  "/export",
  authorizePermission("view_tickets"),
  ticketController.exportTicketsCsv,
);

// GET /customers - Search active customers for autocomplete in TicketForm
router.get("/customers", ticketController.searchCustomers);

// GET /agents - Directory of active agents with open ticket counts
router.get("/agents", ticketController.getAgentsWithCounts);

// POST /bulk/status - Change status for multiple tickets
router.post(
  "/bulk/status",
  authorizePermission("update_status"),
  ticketController.bulkUpdateStatus,
);

// POST /bulk/assign - Assign/unassign multiple tickets
router.post(
  "/bulk/assign",
  authorizePermission("assign_reassign_tickets"),
  ticketController.bulkUpdateAssignment,
);

// POST /bulk/delete - Bulk delete tickets (Admin only)
router.post("/bulk/delete", ticketController.bulkDeleteTickets);

// POST / - Ticket creation
router.post(
  "/",
  authorizeTicketCreation,
  validate(createTicketSchema, createTicketOptions),
  ticketController.createTicket,
);

// GET / - List tickets scoped by role and query filters
router.get("/", authorizePermission("view_tickets"), ticketController.listTickets);

// 2. Resource-level endpoints parameterized by /:id

// GET /:id - Retrieve one ticket (ownership-scoped inside service)
router.get(
  "/:id",
  authorizePermission("view_tickets"),
  validateTicketId,
  ticketController.getTicketById,
);

// PATCH /:id - Edit ticket details (role- and state-scoped in service)
router.patch(
  "/:id",
  validateTicketId,
  validate(updateTicketSchema, updateTicketOptions),
  ticketController.updateTicket,
);

// PATCH /:id/status - Update status
router.patch(
  "/:id/status",
  authorizePermission("update_status"),
  validateTicketId,
  validate(updateStatusSchema, updateStatusOptions),
  ticketController.updateTicketStatus,
);

// PATCH /:id/assignment - Assign/reassign ticket
router.patch(
  "/:id/assignment",
  authorizePermission("assign_reassign_tickets"),
  validateTicketId,
  validate(updateAssignmentSchema, updateAssignmentOptions),
  ticketController.updateTicketAssignment,
);

// DELETE /:id - Delete single ticket (Admin only)
router.delete("/:id", validateTicketId, ticketController.deleteTicket);

// GET /:id/history - Audit trail
router.get(
  "/:id/history",
  authorizePermission("ticket_history"),
  validateTicketId,
  ticketController.getTicketHistory,
);

// POST /:id/rating - Customer CSAT submission on resolved/closed tickets
router.post(
  "/:id/rating",
  validateTicketId,
  validate(submitRatingSchema, submitRatingOptions),
  ticketController.submitTicketRating,
);

// POST /:id/attachments - Upload attachments after ticket creation
router.post(
  "/:id/attachments",
  validateTicketId,
  validate(addAttachmentsSchema, addAttachmentsOptions),
  ticketController.addTicketAttachments,
);

export default router;
