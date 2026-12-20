import express from "express";
import cors from "cors";
import helmet from "helmet";
import sessionMiddleware from "./config/session.js";
import database from "./config/database.js";
import env from "./config/env.js";
import ApiError from "./utils/ApiError.js";
import errorHandler from "./middleware/errorHandler.js";
import requestLogger from "./middleware/requestLogger.js";
import { csrfMiddleware } from "./middleware/csrfProtection.js";
import authRouter from "./modules/auth/auth.routes.js";
import categoryRouter from "./modules/categories/category.routes.js";
import ticketRouter from "./modules/tickets/ticket.routes.js";
import commentRouter from "./modules/comments/comment.routes.js";
import aiRouter from "./modules/ai/ai.routes.js";
import dashboardRouter from "./modules/dashboard/dashboard.routes.js";
import reportsRouter from "./modules/reports/reports.routes.js";
import userRouter from "./modules/users/user.routes.js";
import kbRouter from "./modules/kb/kb.routes.js";
import settingsRouter from "./modules/settings/settings.routes.js";
import teamRouter from "./modules/team/team.routes.js";
import notificationRouter from "./modules/notifications/notification.routes.js";
import searchRouter from "./modules/search/search.routes.js";

const app = express();

// ---------------------------------------------------------------------------
// Trust proxy
// Sits behind a reverse proxy (e.g. Vite dev proxy, Nginx, AWS ALB, Railway, Render).
// Required for req.ip to reflect the real client IP with rate limiting.
// ---------------------------------------------------------------------------
app.set("trust proxy", 1);

// ---------------------------------------------------------------------------
// Security headers (helmet sets sensible defaults)
// ---------------------------------------------------------------------------
app.disable("x-powered-by");
app.use(helmet());
app.use(requestLogger);

// ---------------------------------------------------------------------------
// CORS
// Uses normalized env.corsOrigins (local dev origins in non-production plus any
// configured FRONTEND_ORIGIN / FRONTEND_URL; strict allow-list in production).
// Never reflect arbitrary request origins with credentials:true.
// ---------------------------------------------------------------------------
const corsOptions = {
  origin: env.corsOrigins,
  credentials: true,
  methods: ["GET", "POST", "PATCH", "PUT", "DELETE", "OPTIONS"],
  allowedHeaders: ["Content-Type", "X-CSRF-Token", "X-Requested-With", "X-Request-Id"],
  exposedHeaders: ["X-Request-Id", "X-CSRF-Token"],
  optionsSuccessStatus: 204,
};

app.use(cors(corsOptions));

// ---------------------------------------------------------------------------
// Body parsers — 15mb to allow avatar and ticket attachment uploads up to 10MB
// ---------------------------------------------------------------------------
app.use(express.json({ limit: "15mb" }));
// Tolerate literal `null` JSON bodies on bodyless AI POST routes while keeping
// strict malformed-JSON 400 behavior everywhere else.
app.use((err, req, _res, next) => {
  if (
    err instanceof SyntaxError &&
    err.status === 400 &&
    typeof err.body === "string" &&
    err.body.trim() === "null" &&
    /^\/api\/v1\/tickets\/[^/]+\/ai\/(classify|priority|reply-draft|summary)\/?$/.test(req.path)
  ) {
    req.body = {};
    return next();
  }
  return next(err);
});
app.use(express.urlencoded({ extended: false, limit: "10mb" }));

// ---------------------------------------------------------------------------
// Session middleware
// Must be registered BEFORE any route that reads or writes req.session.
// ---------------------------------------------------------------------------
app.use(sessionMiddleware);

// ---------------------------------------------------------------------------
// Liveness & readiness probes (shared between root and /api/v1)
// ---------------------------------------------------------------------------
function healthHandler(_req, res) {
  res.status(200).json({
    status: "ok",
    message: "AI Help Desk API is running successfully!",
    timestamp: new Date().toISOString(),
  });
}

async function readinessHandler(req, res) {
  try {
    await database.query("SELECT 1");
    res.status(200).json({
      status: "ready",
      timestamp: new Date().toISOString(),
    });
  } catch (err) {
    console.error(`[ready] requestId=${req.id} database check failed:`, err.message);
    res.status(503).json({
      status: "error",
      message: "Service unavailable",
    });
  }
}

app.get("/health", healthHandler);
app.get("/ready", readinessHandler);

// ---------------------------------------------------------------------------
// API v1 routes
// ---------------------------------------------------------------------------
const v1Router = express.Router();

v1Router.get("/health", healthHandler);
v1Router.get("/ready", readinessHandler);

v1Router.use(csrfMiddleware);

v1Router.use("/auth", authRouter);
v1Router.use("/categories", categoryRouter);
v1Router.use("/tickets", ticketRouter);
v1Router.use("/tickets", commentRouter);
v1Router.use("/tickets", aiRouter);
v1Router.use("/dashboard", dashboardRouter);
v1Router.use("/reports", reportsRouter);
v1Router.use("/users", userRouter);
v1Router.use("/kb", kbRouter);
v1Router.use("/settings", settingsRouter);
v1Router.use("/team", teamRouter);
v1Router.use("/notifications", notificationRouter);
v1Router.use("/search", searchRouter);

app.use("/api/v1", v1Router);

// ---------------------------------------------------------------------------
// 404 and global error handler
// ---------------------------------------------------------------------------
app.use((_req, _res, next) => {
  next(new ApiError(404, "Route not found"));
});
app.use(errorHandler);

export default app;
