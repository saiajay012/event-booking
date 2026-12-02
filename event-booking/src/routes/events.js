const express = require("express");
const { pool } = require("../db");
const { requireAuth, requireOrganiser } = require("../auth");
const { badRequest, notFound } = require("../errors");
const inventory = require("../inventory");
const { formatHold } = require("./format");

const router = express.Router();
router.use(requireAuth);

const MAX_CAPACITY = 100000;

function parseEventId(raw) {
  if (!/^\d{1,15}$/.test(String(raw))) throw notFound("Event not found.");
  return raw;
}

// Joined with the ledger so every response shows held / booked / available (G5).
const EVENT_SELECT = `
  SELECT e.id, e.name, e.venue, e.starts_at, e.capacity, e.available, e.created_at,
         e.organiser_id, u.name AS organiser_name, l.held, l.booked
  FROM events e
  JOIN users u ON u.id = e.organiser_id
  JOIN event_ledger l ON l.id = e.id`;

function formatEvent(r) {
  return {
    id: String(r.id),
    name: r.name,
    venue: r.venue,
    startsAt: r.starts_at,
    organiser: { id: String(r.organiser_id), name: r.organiser_name },
    capacity: r.capacity,
    available: r.available,
    held: r.held,
    booked: r.booked,
    // True when the counter matches a recount of the raw rows.
    reconciled: r.available === r.capacity - r.held - r.booked,
    createdAt: r.created_at,
  };
}

router.get("/", async (_req, res) => {
  await inventory.sweepExpired(); // lazy expiry so the numbers are live (G2)
  const { rows } = await pool.query(`${EVENT_SELECT} ORDER BY e.starts_at NULLS LAST, e.id DESC LIMIT 200`);
  res.json({ events: rows.map(formatEvent), holdTtlSeconds: inventory.HOLD_TTL_SECONDS });
});

router.post("/", requireOrganiser, async (req, res) => {
  const name = String(req.body?.name ?? "").trim();
  const venue = String(req.body?.venue ?? "").trim() || null;
  const capacity = req.body?.capacity;
  const startsAtRaw = req.body?.startsAt;

  if (!name || name.length > 120) throw badRequest("Event name is required (max 120 characters).");
  if (!Number.isInteger(capacity) || capacity < 1 || capacity > MAX_CAPACITY) {
    throw badRequest(`capacity must be a whole number from 1 to ${MAX_CAPACITY}.`);
  }
  if (venue && venue.length > 120) throw badRequest("Venue is too long (max 120 characters).");
  let startsAt = null;
  if (startsAtRaw) {
    startsAt = new Date(startsAtRaw);
    if (isNaN(startsAt)) throw badRequest("startsAt must be a valid date-time.");
  }

  const { rows } = await pool.query(
    `INSERT INTO events (organiser_id, name, venue, starts_at, capacity, available)
     VALUES ($1, $2, $3, $4, $5, $5) RETURNING id`,
    [req.user.id, name, venue, startsAt, capacity]
  );
  const full = await pool.query(`${EVENT_SELECT} WHERE e.id = $1`, [rows[0].id]);
  res.status(201).json({ event: formatEvent(full.rows[0]) });
});

router.get("/:id", async (req, res) => {
  const id = parseEventId(req.params.id);
  await inventory.sweepExpired(id);
  const { rows } = await pool.query(`${EVENT_SELECT} WHERE e.id = $1`, [id]);
  if (!rows[0]) throw notFound("Event not found.");
  res.json({ event: formatEvent(rows[0]) });
});

router.post("/:id/holds", async (req, res) => {
  const id = parseEventId(req.params.id);
  const hold = await inventory.createHold(req.user.id, id, req.body?.seats);
  res.status(201).json({ hold: formatHold(hold) });
});

module.exports = router;
