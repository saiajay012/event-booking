const express = require("express");
const bcrypt = require("bcryptjs");
const { pool } = require("./db");
const { signToken, requireAuth, requireOrganiser } = require("./auth");
const { AppError, badRequest, unauthorized, notFound } = require("./errors");
const inventory = require("./inventory");

// ---------- formatters ----------
function trip(r) {
  return r.event_name === undefined ? undefined : {
    name: r.event_name,
    from: r.from_city,
    to: r.to_city,
    busType: r.bus_type,
    fare: r.fare,
    departsAt: r.starts_at,
    boardingPoint: r.venue,
    capacity: r.event_capacity,
  };
}

function formatHold(h) {
  return {
    id: h.id,
    eventId: String(h.event_id),
    eventName: h.event_name,
    trip: trip(h),
    seats: h.seats,
    seatNumbers: h.seat_numbers,
    status: h.status,
    expiresAt: h.expires_at,
    serverTime: h.server_time ?? new Date(),
    createdAt: h.created_at,
  };
}

function formatBooking(b) {
  return {
    id: b.id,
    holdId: b.hold_id,
    eventId: String(b.event_id),
    eventName: b.event_name,
    trip: trip(b),
    seats: b.seats,
    seatNumbers: b.seat_numbers,
    status: b.status,
    idempotencyKey: b.idempotency_key,
    createdAt: b.created_at,
    cancelledAt: b.cancelled_at,
  };
}

// ---------- auth ----------
const auth = express.Router();
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const publicUser = (u) => ({ id: String(u.id), name: u.name, email: u.email, role: u.role });

auth.post("/signup", async (req, res) => {
  const name = String(req.body?.name ?? "").trim();
  const email = String(req.body?.email ?? "").trim().toLowerCase();
  const password = String(req.body?.password ?? "");
  const role = req.body?.role === "organiser" ? "organiser" : "user";

  if (!name || name.length > 80) throw badRequest("Name is required (max 80 characters).");
  if (!EMAIL_RE.test(email) || email.length > 200) throw badRequest("Enter a valid email address.");
  if (password.length < 8 || password.length > 200) throw badRequest("Password must be at least 8 characters.");

  const hash = await bcrypt.hash(password, 10);
  try {
    const { rows } = await pool.query(
      `INSERT INTO users (name, email, password_hash, role) VALUES ($1, $2, $3, $4) RETURNING *`,
      [name, email, hash, role]
    );
    res.status(201).json({ token: signToken(rows[0]), user: publicUser(rows[0]) });
  } catch (err) {
    if (err.code === "23505") throw new AppError(409, "EMAIL_TAKEN", "An account with this email already exists.");
    throw err;
  }
});

auth.post("/login", async (req, res) => {
  const email = String(req.body?.email ?? "").trim().toLowerCase();
  const password = String(req.body?.password ?? "");
  const { rows } = await pool.query("SELECT * FROM users WHERE email = $1", [email]);
  if (!rows[0] || !(await bcrypt.compare(password, rows[0].password_hash))) {
    throw unauthorized("Wrong email or password.");
  }
  res.json({ token: signToken(rows[0]), user: publicUser(rows[0]) });
});

auth.get("/me", requireAuth, async (req, res) => {
  const { rows } = await pool.query("SELECT * FROM users WHERE id = $1", [req.user.id]);
  if (!rows[0]) throw unauthorized();
  res.json({ user: publicUser(rows[0]) });
});

// ---------- events ----------
const events = express.Router();
events.use(requireAuth);

const MAX_CAPACITY = 60;
const BUS_TYPES = ["AC Sleeper", "Non-AC Sleeper", "AC Seater", "Non-AC Seater"];

function parseEventId(raw) {
  if (!/^\d{1,15}$/.test(String(raw))) throw notFound("Trip not found.");
  return raw;
}

const EVENT_SELECT = `
  SELECT e.id, e.name, e.venue, e.starts_at, e.capacity, e.available, e.created_at,
         e.from_city, e.to_city, e.bus_type, e.fare,
         e.organiser_id, u.name AS organiser_name, l.held, l.booked, l.claimed
  FROM events e
  JOIN users u ON u.id = e.organiser_id
  JOIN event_ledger l ON l.id = e.id`;

function formatEvent(r) {
  return {
    id: String(r.id),
    name: r.name,
    from: r.from_city,
    to: r.to_city,
    busType: r.bus_type,
    fare: r.fare,
    venue: r.venue,
    startsAt: r.starts_at,
    organiser: { id: String(r.organiser_id), name: r.organiser_name },
    capacity: r.capacity,
    available: r.available,
    held: r.held,
    booked: r.booked,
    reconciled: r.available === r.capacity - r.held - r.booked && r.claimed === r.held + r.booked,
    createdAt: r.created_at,
  };
}

const text = (v, max, label, required = false) => {
  const s = String(v ?? "").trim();
  if (required && !s) throw badRequest(`${label} is required.`);
  if (s.length > max) throw badRequest(`${label} is too long (max ${max} characters).`);
  return s || null;
};

events.get("/", async (_req, res) => {
  await inventory.sweepExpired();
  const { rows } = await pool.query(`${EVENT_SELECT} ORDER BY e.starts_at NULLS LAST, e.id DESC LIMIT 200`);
  res.json({ events: rows.map(formatEvent), holdTtlSeconds: inventory.HOLD_TTL_SECONDS });
});

events.post("/", requireOrganiser, async (req, res) => {
  const b = req.body || {};
  const name = text(b.name, 120, "Operator / bus name", true);
  const from = text(b.from, 60, "From");
  const to = text(b.to, 60, "To");
  const venue = text(b.venue, 120, "Boarding point");
  const capacity = b.capacity;
  const fare = b.fare ?? null;
  const busType = b.busType ?? null;

  if (!Number.isInteger(capacity) || capacity < 1 || capacity > MAX_CAPACITY) {
    throw badRequest(`Seats must be a whole number from 1 to ${MAX_CAPACITY}.`);
  }
  if (from && to && from.toLowerCase() === to.toLowerCase()) throw badRequest("From and To must be different.");
  if (fare !== null && (!Number.isInteger(fare) || fare < 0 || fare > 100000)) {
    throw badRequest("Fare must be a whole number of rupees from 0 to 100000.");
  }
  if (busType !== null && !BUS_TYPES.includes(busType)) {
    throw badRequest(`Bus type must be one of: ${BUS_TYPES.join(", ")}.`);
  }
  let startsAt = null;
  if (b.startsAt) {
    startsAt = new Date(b.startsAt);
    if (isNaN(startsAt)) throw badRequest("Departure must be a valid date-time.");
  }

  const { rows } = await pool.query(
    `INSERT INTO events (organiser_id, name, venue, starts_at, capacity, available, from_city, to_city, bus_type, fare)
     VALUES ($1, $2, $3, $4, $5, $5, $6, $7, $8, $9) RETURNING id`,
    [req.user.id, name, venue, startsAt, capacity, from, to, busType, fare]
  );
  const full = await pool.query(`${EVENT_SELECT} WHERE e.id = $1`, [rows[0].id]);
  res.status(201).json({ event: formatEvent(full.rows[0]) });
});

events.get("/:id", async (req, res) => {
  const id = parseEventId(req.params.id);
  await inventory.sweepExpired(id);
  const [ev, claims] = await Promise.all([
    pool.query(`${EVENT_SELECT} WHERE e.id = $1`, [id]),
    pool.query(
      `SELECT c.seat_no, h.status, (h.user_id = $2) AS mine
       FROM seat_claims c JOIN holds h ON h.id = c.hold_id
       WHERE c.event_id = $1 ORDER BY c.seat_no`,
      [id, req.user.id]
    ),
  ]);
  if (!ev.rows[0]) throw notFound("Trip not found.");
  const taken = new Map(claims.rows.map((r) => [r.seat_no, r]));
  const seats = Array.from({ length: ev.rows[0].capacity }, (_, i) => {
    const c = taken.get(i + 1);
    return {
      no: i + 1,
      state: !c ? "free" : c.status === "CONFIRMED" ? "booked" : "held",
      mine: Boolean(c?.mine),
    };
  });
  res.json({ event: formatEvent(ev.rows[0]), seats });
});

events.post("/:id/holds", async (req, res) => {
  const id = parseEventId(req.params.id);
  const hold = await inventory.createHold(req.user.id, id, req.body?.seats);
  res.status(201).json({ hold: formatHold(hold) });
});

// ---------- me (holds & bookings) ----------
const me = express.Router();
me.use(requireAuth);

me.post("/holds/:id/confirm", async (req, res) => {
  const key = req.get("Idempotency-Key") ?? req.body?.idempotencyKey;
  const { booking, replayed } = await inventory.confirmHold(req.user.id, req.params.id, key);
  res.status(replayed ? 200 : 201)
    .set("Idempotent-Replayed", String(replayed))
    .json({ booking: formatBooking(booking), replayed });
});

me.post("/holds/:id/cancel", async (req, res) => {
  const hold = await inventory.cancelHold(req.user.id, req.params.id);
  res.json({ hold: formatHold(hold) });
});

me.post("/bookings/:id/cancel", async (req, res) => {
  const booking = await inventory.cancelBooking(req.user.id, req.params.id);
  res.json({ booking: formatBooking(booking) });
});

me.get("/me/bookings", async (req, res) => {
  await inventory.sweepExpired();
  const [holds, bookings] = await Promise.all([
    pool.query(
      `SELECT h.*, e.name AS event_name, e.from_city, e.to_city, e.bus_type, e.fare, e.starts_at, e.venue, e.capacity AS event_capacity,
              now() AS server_time
       FROM holds h JOIN events e ON e.id = h.event_id
       WHERE h.user_id = $1 ORDER BY h.created_at DESC LIMIT 100`,
      [req.user.id]
    ),
    pool.query(
      `SELECT b.*, e.name AS event_name, e.from_city, e.to_city, e.bus_type, e.fare, e.starts_at, e.venue, e.capacity AS event_capacity
       FROM bookings b JOIN events e ON e.id = b.event_id
       WHERE b.user_id = $1 ORDER BY b.created_at DESC LIMIT 100`,
      [req.user.id]
    ),
  ]);
  res.json({ holds: holds.rows.map(formatHold), bookings: bookings.rows.map(formatBooking) });
});

module.exports = { auth, events, me };
