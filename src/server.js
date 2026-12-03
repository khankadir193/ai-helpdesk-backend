import app from "./app.js";
import env from "./config/env.js";
import database from "./config/database.js";
import { sessionPool, sessionStore } from "./config/session.js";

const server = app.listen(env.port, () => {
  console.log(`API listening on port ${env.port} (${env.nodeEnv})`);
});

const SHUTDOWN_TIMEOUT_MS = 10000;
let shuttingDown = false;

function shutdown(signal) {
  if (shuttingDown) {
    return;
  }
  shuttingDown = true;
  console.log(`${signal} received; shutting down`);

  const forceExitTimer = setTimeout(() => {
    console.error("Graceful shutdown timed out; exiting forcefully");
    process.exit(1);
  }, SHUTDOWN_TIMEOUT_MS);
  forceExitTimer.unref?.();

  server.close(async (error) => {
    try {
      if (typeof sessionStore.close === "function") {
        await sessionStore.close();
      }
      await Promise.allSettled([
        database.close(),
        sessionPool.end(),
      ]);
      clearTimeout(forceExitTimer);
      if (error) {
        console.error("HTTP server shutdown failed:", error);
        process.exitCode = 1;
      }
    } catch (databaseError) {
      clearTimeout(forceExitTimer);
      console.error("Database pool shutdown failed:", databaseError);
      process.exitCode = 1;
    }
  });

  if (typeof server.closeIdleConnections === "function") {
    server.closeIdleConnections();
  }
}

process.on("SIGINT", () => shutdown("SIGINT"));
process.on("SIGTERM", () => shutdown("SIGTERM"));
