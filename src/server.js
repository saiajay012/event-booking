require("dotenv").config();
const { createApp } = require("./app");
const { pool, migrate } = require("./db");
const { startSweeper } = require("./inventory");

const PORT = Number(process.env.PORT || 3000);

async function main() {
  await migrate();
  const stopSweeper = startSweeper();
  const server = createApp().listen(PORT, () => console.log(`Listening on http://localhost:${PORT}`));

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
