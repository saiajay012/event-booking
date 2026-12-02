function formatHold(h) {
  return {
    id: h.id,
    eventId: String(h.event_id),
    eventName: h.event_name,
    seats: h.seats,
    status: h.status,
    expiresAt: h.expires_at,
    // The client uses serverTime to show an accurate countdown even if its clock is off.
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
    seats: b.seats,
    status: b.status,
    idempotencyKey: b.idempotency_key,
    createdAt: b.created_at,
    cancelledAt: b.cancelled_at,
  };
}

module.exports = { formatHold, formatBooking };
