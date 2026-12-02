// "Events" are bus trips: a bus with a fixed number of seats leaving at a set time.
const express = require("express");
const { pool } = require("../db");
const { requireAuth, requireOrganiser } = require("../auth");
const { badRequest, notFound } = require("../errors");
const inventory = require("../inventory");
const { formatHold } = require("./format");

const router = express.Router();
router.use(requireAuth);

const MAX_CAPACITY = 60; // one bus
const BUS_TYPES = ["AC Sleeper", "Non-AC Sleeper", "AC Seater", "Non-AC Seater"];

function parseEventId(raw) {
  if (!/^\d{1,15}$/.test(String(raw))) throw notFound("Trip not found.");
  return raw;
}

// Joined with the ledger so every response shows held / booked / available (G5).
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
    name: r.name,                 // operator / bus name
    from: r.from_city,
    to: r.to_city,
    busType: r.bus_type,
    fare: r.fare,
    venue: r.venue,               // boarding point
    startsAt: r.starts_at,        // departure time
    organiser: { id: String(r.organiser_id), name: r.organiser_name },
    capacity: r.capacity,
    available: r.available,
    held: r.held,
    booked: r.booked,
    // True when the counter AND the seat map both match a recount of the raw rows.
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

router.get("/", async (_req, res) => {
  await inventory.sweepExpired(); // lazy expiry so the numbers are live (G2)
  const { rows } = await pool.query(`${EVENT_SELECT} ORDER BY e.starts_at NULLS LAST, e.id DESC LIMIT 200`);
  res.json({ events: rows.map(formatEvent), holdTtlSeconds: inventory.HOLD_TTL_SECONDS });
});

router.post("/", requireOrganiser, async (req, res) => {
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

router.get("/:id", async (req, res) => {
  const id = parseEventId(req.params.id);
  await inventory.sweepExpired(id);
  const [ev, claims] = await Promise.all([
    pool.query(`${EVENT_SELECT} WHERE e.id = $1`, [id]),
    // Seat map. Only says whether a seat is held or booked and whether it is YOURS -
    // other users' identities are never sent.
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

router.post("/:id/holds", async (req, res) => {
  const id = parseEventId(req.params.id);
  const hold = await inventory.createHold(req.user.id, id, req.body?.seats);
  res.status(201).json({ hold: formatHold(hold) });
});

module.exports = router;
