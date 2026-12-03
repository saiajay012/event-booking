require("dotenv").config();
const path = require("path");
const express = require("express");
const { pool, migrate } = require("./db");
const { AppError } = require("./errors");
const { startSweeper } = require("./inventory");

const PORT = Number(process.env.PORT || 3000);

async function main() {
  await migrate();
  const stopSweeper = startSweeper();

  const app = express();
  app.set("trust proxy", 1);
  app.disable("x-powered-by");
  app.use(express.json({ limit: "20kb" }));

  app.get("/api/health", async (_req, res) => {
    await pool.query("SELECT 1");
    res.json({ ok: true });
  });

  const { auth, events, me } = require("./routes");
  app.use("/api/auth", auth);
  app.use("/api/events", events);
  app.use("/api", me);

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
    if (err.code === "23514") {
      return res.status(409).json({ error: { code: "CONSTRAINT", message: "Not enough seats." } });
    }
    console.error(err);
    res.status(500).json({ error: { code: "INTERNAL", message: "Something went wrong." } });
  });

  const server = app.listen(PORT, () => console.log(`Listening on http://localhost:${PORT}`));

  const shutdown = () => {
    stopSweeper();
    server.close(() => pool.end().then(() => process.exit(0)));
  };
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);
}

main().catch((err) => {
  console.error("Failed to start:", err);
  process.exit(1);
});
