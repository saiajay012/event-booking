const express = require("express");
const { pool } = require("../db");
const { requireAuth } = require("../auth");
const inventory = require("../inventory");
const { formatHold, formatBooking } = require("./format");

const router = express.Router();
router.use(requireAuth);

// Holds & bookings actions. Ownership is enforced inside inventory.js with
// `WHERE ... AND user_id = $2`, using the id from the verified token (G4).
router.post("/holds/:id/confirm", async (req, res) => {
  const key = req.get("Idempotency-Key") ?? req.body?.idempotencyKey;
  const { booking, replayed } = await inventory.confirmHold(req.user.id, req.params.id, key);
  res.status(replayed ? 200 : 201)
    .set("Idempotent-Replayed", String(replayed))
    .json({ booking: formatBooking(booking), replayed });
});

router.post("/holds/:id/cancel", async (req, res) => {
  const hold = await inventory.cancelHold(req.user.id, req.params.id);
  res.json({ hold: formatHold(hold) });
});

router.post("/bookings/:id/cancel", async (req, res) => {
  const booking = await inventory.cancelBooking(req.user.id, req.params.id);
  res.json({ booking: formatBooking(booking) });
});

// "My bookings": only the signed-in user's own rows.
router.get("/me/bookings", async (req, res) => {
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

module.exports = router;
