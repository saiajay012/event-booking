// Test harness: real Postgres (TEST_DATABASE_URL), real HTTP server on a random port.
process.env.DATABASE_URL =
  process.env.TEST_DATABASE_URL || "postgres://app:app@localhost:5432/booking_test";
process.env.PG_POOL_MAX = process.env.PG_POOL_MAX || "20";
process.env.JWT_SECRET = "test-secret";

const { createApp } = require("../src/app");
const { pool, migrate } = require("../src/db");
const { signToken } = require("../src/auth");

let server, baseUrl;

async function start() {
  await migrate();
  await pool.query("TRUNCATE bookings, holds, events, users RESTART IDENTITY CASCADE");
  server = createApp().listen(0);
  await new Promise((r) => server.once("listening", r));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
}

async function stop() {
  await new Promise((r) => server.close(r));
  await pool.end();
}

async function api(method, path, { token, body, headers = {} } = {}) {
  const res = await fetch(baseUrl + path, {
    method,
    headers: {
      "content-type": "application/json",
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...headers,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null, headers: res.headers };
}

let counter = 0;
/** Fast user creation straight in the DB (skips bcrypt) for bulk concurrency tests. */
async function makeUser(role = "user") {
  counter++;
  const { rows } = await pool.query(
    `INSERT INTO users (name, email, password_hash, role) VALUES ($1, $2, 'x', $3) RETURNING *`,
    [`User ${counter}`, `u${counter}-${Date.now()}@test.dev`, role]
  );
  return { ...rows[0], token: signToken(rows[0]) };
}

async function makeEvent(organiser, capacity, name = "Test event") {
  const r = await api("POST", "/api/events", { token: organiser.token, body: { name, capacity } });
  if (r.status !== 201) throw new Error("event create failed: " + JSON.stringify(r.body));
  return r.body.event;
}

async function ledger(eventId) {
  const { rows } = await pool.query("SELECT * FROM event_ledger WHERE id = $1", [eventId]);
  return rows[0];
}

module.exports = { start, stop, api, makeUser, makeEvent, ledger, pool };
