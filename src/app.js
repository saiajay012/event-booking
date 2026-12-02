const path = require("path");
const express = require("express");
const { pool } = require("./db");
const { AppError } = require("./errors");

function createApp() {
  const app = express();
  app.set("trust proxy", 1);
  app.disable("x-powered-by");
  app.use(express.json({ limit: "20kb" }));

  app.get("/api/health", async (_req, res) => {
    await pool.query("SELECT 1");
    res.json({ ok: true });
  });

  app.use("/api/auth", require("./routes/auth"));
  app.use("/api/events", require("./routes/events"));
  app.use("/api", require("./routes/me"));

  app.use("/api", (_req, _res, next) => next(new AppError(404, "NOT_FOUND", "No such API route.")));

  app.use(express.static(path.join(__dirname, "..", "public")));

  app.get("/{*path}", (_req, res) => res.sendFile(path.join(__dirname, "..", "public", "index.html")));

  // eslint-disable-next-line no-unused-vars
  app.use((err, _req, res, _next) => {
    if (err instanceof AppError) {
      return res.status(err.status).json({ error: { code: err.code, message: err.message, ...err.extra } });
    }
    if (err.type === "entity.parse.failed") {
      return res.status(400).json({ error: { code: "BAD_JSON", message: "Request body is not valid JSON." } });
    }
    // The CHECK constraint fired: the database refused an oversell (should never reach here).
    if (err.code === "23514") {
      console.error("[constraint]", err.constraint, err.message);
      return res.status(409).json({ error: { code: "CONSTRAINT", message: "Not enough seats." } });
    }
    console.error(err);
    res.status(500).json({ error: { code: "INTERNAL", message: "Something went wrong." } });
  });

  return app;
}

module.exports = { createApp };
