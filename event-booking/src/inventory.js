/**
 * Seat inventory: the part that must be correct under concurrency.
 *
 * The rule (G1/G5):  events.available = capacity - ACTIVE holds - CONFIRMED bookings
 *
 * Every change to `available` is ONE conditional UPDATE, and the CHECK constraint
 * `available >= 0 AND available <= capacity` on the events table backs it up.
 * Status changes on holds/bookings are also conditional UPDATEs (WHERE status = ...),
 * so two requests can never both "win" the same transition: the second one waits on
 * the row lock, re-checks the WHERE clause, and matches 0 rows.
 */
const { pool, tx } = require("./db");
const { AppError, badRequest, forbidden, notFound } = require("./errors");

const HOLD_TTL_SECONDS = Number(process.env.HOLD_TTL_SECONDS || 120);
const MAX_SEATS_PER_HOLD = Number(process.env.MAX_SEATS_PER_HOLD || 10);
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function assertUuid(id, what) {
  if (typeof id !== "string" || !UUID_RE.test(id)) throw notFound(`${what} not found.`);
}

/**
 * G2: expire ACTIVE holds whose TTL has passed and give their seats back.
 * Single statement: the holds UPDATE and the events UPDATE commit together.
 * A hold can only be expired once because of `WHERE status = 'ACTIVE'`.
 * Called lazily before every read/hold (scoped to one event) and by a background sweeper.
 */
async function sweepExpired(eventId = null, client = pool) {
  const params = eventId == null ? [] : [eventId];
  const { rowCount } = await client.query(
    `WITH expired AS (
       UPDATE holds SET status = 'EXPIRED', updated_at = now()
       WHERE status = 'ACTIVE' AND expires_at <= now()
       ${eventId == null ? "" : "AND event_id = $1"}
       RETURNING event_id, seats
     ), per_event AS (
       SELECT event_id, SUM(seats)::int AS seats FROM expired GROUP BY event_id
     )
     UPDATE events e SET available = e.available + p.seats
     FROM per_event p WHERE e.id = p.event_id`,
    params
  );
  return rowCount; // number of events that got seats back
}

/** Background sweeper; only one instance sweeps at a time (advisory lock). */
function startSweeper(intervalMs = Number(process.env.SWEEP_INTERVAL_MS || 5000)) {
  const timer = setInterval(async () => {
    try {
      await tx(async (c) => {
        const { rows } = await c.query("SELECT pg_try_advisory_xact_lock(777001) AS ok");
        if (rows[0].ok) await sweepExpired(null, c);
      });
    } catch (err) {
      console.error("[sweeper]", err.message);
    }
  }, intervalMs);
  timer.unref();
  return () => clearInterval(timer);
}

/** G1: place a hold. The conditional UPDATE is the oversell guard. */
async function createHold(userId, eventId, seats) {
  if (!Number.isInteger(seats) || seats < 1 || seats > MAX_SEATS_PER_HOLD) {
    throw badRequest(`seats must be a whole number from 1 to ${MAX_SEATS_PER_HOLD}.`);
  }
  await sweepExpired(eventId); // free any lapsed seats first, so they are bookable again

  return tx(async (c) => {
    // Atomic check-and-decrement. Concurrent requests queue on the event row lock;
    // each re-evaluates `available >= $2` against the latest committed value.
    const dec = await c.query(
      `UPDATE events SET available = available - $2
       WHERE id = $1 AND available >= $2
       RETURNING available`,
      [eventId, seats]
    );
    if (dec.rowCount === 0) {
      const ev = await c.query("SELECT available FROM events WHERE id = $1", [eventId]);
      if (ev.rowCount === 0) throw notFound("Event not found.");
      throw new AppError(409, "NOT_ENOUGH_SEATS",
        `Only ${ev.rows[0].available} seat(s) left.`, { available: ev.rows[0].available });
    }
    const { rows } = await c.query(
      `INSERT INTO holds (event_id, user_id, seats, expires_at)
       VALUES ($1, $2, $3, now() + make_interval(secs => $4))
       RETURNING *, now() AS server_time`,
      [eventId, userId, seats, HOLD_TTL_SECONDS]
    );
    return rows[0];
  });
}

/** Explain why a hold transition matched 0 rows (owner check happens here too: G4). */
async function diagnoseHold(c, holdId, userId) {
  const { rows } = await c.query(
    "SELECT *, (expires_at <= now()) AS lapsed FROM holds WHERE id = $1", [holdId]);
  const h = rows[0];
  if (!h) return notFound("Hold not found.");
  if (String(h.user_id) !== String(userId)) return forbidden("This hold belongs to another user.");
  if (h.status === "CONFIRMED") return new AppError(409, "HOLD_ALREADY_CONFIRMED", "This hold is already confirmed.");
  if (h.status === "CANCELLED") return new AppError(409, "HOLD_CANCELLED", "This hold was cancelled.");
  if (h.status === "EXPIRED" || h.lapsed) return new AppError(410, "HOLD_EXPIRED", "This hold has expired. Please hold seats again.");
  return new AppError(409, "CONFLICT", "Hold could not be updated.");
}

/**
 * G3: confirm a hold into a booking, idempotently.
 * - Same (user, key) again          -> the stored booking is returned (replayed: true)
 * - Same key, different hold        -> 422
 * - Concurrent retries of one key   -> one wins; the others block on the hold row lock,
 *                                      then find the committed booking and return it
 * - UNIQUE (user_id, idempotency_key) and UNIQUE (hold_id) make a 2nd booking impossible
 */
async function confirmHold(userId, holdId, idempotencyKey) {
  assertUuid(holdId, "Hold");
  if (typeof idempotencyKey !== "string" || !idempotencyKey.trim() || idempotencyKey.length > 200) {
    throw badRequest("An Idempotency-Key header (1-200 chars) is required to confirm.");
  }
  const key = idempotencyKey.trim();

  const attempt = () => tx(async (c) => {
    const replay = await findByKey(c, userId, key, holdId);
    if (replay) return replay;

    const upd = await c.query(
      `UPDATE holds SET status = 'CONFIRMED', updated_at = now()
       WHERE id = $1 AND user_id = $2 AND status = 'ACTIVE' AND expires_at > now()
       RETURNING *`,
      [holdId, userId]
    );
    if (upd.rowCount === 0) {
      // Maybe a concurrent request with the same key just committed: return its booking.
      const again = await findByKey(c, userId, key, holdId);
      if (again) return again;
      throw await diagnoseHold(c, holdId, userId);
    }
    const h = upd.rows[0];
    // Seats move from "held" to "booked": `available` does not change.
    const { rows } = await c.query(
      `INSERT INTO bookings (hold_id, event_id, user_id, seats, idempotency_key)
       VALUES ($1, $2, $3, $4, $5) RETURNING *`,
      [h.id, h.event_id, userId, h.seats, key]
    );
    return { booking: rows[0], replayed: false };
  });

  try {
    return await attempt();
  } catch (err) {
    // Unique violation: a concurrent request used the same key (maybe for another hold).
    // Our transaction rolled back; run again and the replay/422 path decides.
    if (err.code === "23505") return attempt();
    throw err;
  }
}

async function findByKey(c, userId, key, holdId) {
  const { rows } = await c.query(
    "SELECT * FROM bookings WHERE user_id = $1 AND idempotency_key = $2", [userId, key]);
  if (!rows[0]) return null;
  if (rows[0].hold_id !== holdId) {
    throw new AppError(422, "IDEMPOTENCY_KEY_REUSED",
      "This idempotency key was already used to confirm a different hold.");
  }
  return { booking: rows[0], replayed: true };
}

/** Cancel an ACTIVE hold and return its seats (G4: owner-only). */
async function cancelHold(userId, holdId) {
  assertUuid(holdId, "Hold");
  return tx(async (c) => {
    const upd = await c.query(
      `UPDATE holds SET status = 'CANCELLED', updated_at = now()
       WHERE id = $1 AND user_id = $2 AND status = 'ACTIVE'
       RETURNING *`,
      [holdId, userId]
    );
    if (upd.rowCount === 0) throw await diagnoseHold(c, holdId, userId);
    const h = upd.rows[0];
    await c.query("UPDATE events SET available = available + $2 WHERE id = $1", [h.event_id, h.seats]);
    return h;
  });
}

/** Cancel a CONFIRMED booking and return its seats (G4: owner-only). */
async function cancelBooking(userId, bookingId) {
  assertUuid(bookingId, "Booking");
  return tx(async (c) => {
    const upd = await c.query(
      `UPDATE bookings SET status = 'CANCELLED', cancelled_at = now()
       WHERE id = $1 AND user_id = $2 AND status = 'CONFIRMED'
       RETURNING *`,
      [bookingId, userId]
    );
    if (upd.rowCount === 0) {
      const { rows } = await c.query("SELECT user_id, status FROM bookings WHERE id = $1", [bookingId]);
      if (!rows[0]) throw notFound("Booking not found.");
      if (String(rows[0].user_id) !== String(userId)) throw forbidden("This booking belongs to another user.");
      throw new AppError(409, "BOOKING_ALREADY_CANCELLED", "This booking is already cancelled.");
    }
    const b = upd.rows[0];
    await c.query("UPDATE events SET available = available + $2 WHERE id = $1", [b.event_id, b.seats]);
    return b;
  });
}

module.exports = {
  HOLD_TTL_SECONDS, MAX_SEATS_PER_HOLD,
  sweepExpired, startSweeper, createHold, confirmHold, cancelHold, cancelBooking,
};
