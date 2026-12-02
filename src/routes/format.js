// Trip details joined in by "My bookings" (absent elsewhere, which is fine).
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
    trip: trip(b),
    seats: b.seats,
    seatNumbers: b.seat_numbers,
    status: b.status,
    idempotencyKey: b.idempotency_key,
    createdAt: b.created_at,
    cancelledAt: b.cancelled_at,
  };
}

module.exports = { formatHold, formatBooking };
