const fs = require("fs");
const path = require("path");
const { Pool } = require("pg");

if (!process.env.DATABASE_URL) {
  throw new Error("DATABASE_URL is not set. Copy .env.example and point it at a Postgres database.");
}

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  max: Number(process.env.PG_POOL_MAX || 10),
});

// Postgres error codes we retry on: deadlock and serialization failure.
const RETRYABLE = new Set(["40P01", "40001"]);

/**
 * Run fn(client) inside a transaction. Rolls back on any error.
 * Deadlocks / serialization failures are retried a few times, because under heavy
 * concurrency Postgres may abort one of two competing transactions on purpose.
 */
async function tx(fn, { retries = 3 } = {}) {
  for (let attempt = 0; ; attempt++) {
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const result = await fn(client);
      await client.query("COMMIT");
      return result;
    } catch (err) {
      await client.query("ROLLBACK").catch(() => {});
      if (RETRYABLE.has(err.code) && attempt < retries) continue;
      throw err;
    } finally {
      client.release();
    }
  }
}

async function migrate() {
  const sql = fs.readFileSync(path.join(__dirname, "schema.sql"), "utf8");
  // Advisory lock so two app instances starting together don't race on CREATE.
  await tx(async (c) => {
    await c.query("SELECT pg_advisory_xact_lock(424242)");
    await c.query(sql);
  });
}

module.exports = { pool, tx, migrate };
