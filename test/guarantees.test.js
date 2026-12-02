const { test, before, after, describe } = require("node:test");
const assert = require("node:assert/strict");
const { start, stop, api, makeUser, makeEvent, ledger, pool } = require("./helpers");

before(start);
after(stop);

const reconciled = (l) => l.available === l.capacity - l.held - l.booked && l.claimed === l.held + l.booked;

describe("G1 - no oversell under concurrency", () => {
  test("100 users race for 10 seats: exactly 10 holds succeed", async () => {
    const org = await makeUser("organiser");
    const ev = await makeEvent(org, 10);
    const users = await Promise.all(Array.from({ length: 100 }, () => makeUser()));

    const results = await Promise.all(users.map((u) =>
      api("POST", `/api/events/${ev.id}/holds`, { token: u.token, body: { seats: 1 } })));

    const ok = results.filter((r) => r.status === 201).length;
    const full = results.filter((r) => r.status === 409).length;
    assert.equal(ok, 10);
    assert.equal(full, 90);
    const l = await ledger(ev.id);
    assert.equal(l.available, 0);
    assert.equal(l.held, 10);
    assert.ok(reconciled(l));
    // Auto-assigned seat numbers are 1..10, each exactly once.
    const seats = results.filter((r) => r.status === 201).flatMap((r) => r.body.hold.seatNumbers).sort((a, b) => a - b);
    assert.deepEqual(seats, [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
  });

  test("multi-seat holds never exceed capacity (7 seats, 30 requests of 2)", async () => {
    const org = await makeUser("organiser");
    const ev = await makeEvent(org, 7);
    const users = await Promise.all(Array.from({ length: 30 }, () => makeUser()));
    const results = await Promise.all(users.map((u) =>
      api("POST", `/api/events/${ev.id}/holds`, { token: u.token, body: { seats: 2 } })));
    assert.equal(results.filter((r) => r.status === 201).length, 3);
    const l = await ledger(ev.id);
    assert.equal(l.held, 6);
    assert.equal(l.available, 1);
    assert.ok(reconciled(l));
  });

  test("the database itself refuses a negative counter (CHECK constraint)", async () => {
    const org = await makeUser("organiser");
    const ev = await makeEvent(org, 1);
    await assert.rejects(
      pool.query("UPDATE events SET available = available - 2 WHERE id = $1", [ev.id]),
      (err) => err.code === "23514"
    );
  });

  test("invalid seat counts are rejected", async () => {
    const org = await makeUser("organiser");
    const u = await makeUser();
    const ev = await makeEvent(org, 5);
    for (const seats of [0, -1, 1.5, "2", 11, null]) {
      const r = await api("POST", `/api/events/${ev.id}/holds`, { token: u.token, body: { seats } });
      assert.equal(r.status, 400, `seats=${seats}`);
    }
    assert.equal((await ledger(ev.id)).available, 5);
  });
});

describe("G2 - holds release themselves", () => {
  test("an expired hold returns its seats and can no longer be confirmed", async () => {
    const org = await makeUser("organiser");
    const a = await makeUser();
    const b = await makeUser();
    const ev = await makeEvent(org, 2);

    const h = await api("POST", `/api/events/${ev.id}/holds`, { token: a.token, body: { seats: 2 } });
    assert.equal(h.status, 201);
    // TTL is visible to the client.
    assert.ok(new Date(h.body.hold.expiresAt) > new Date(h.body.hold.serverTime));

    const blocked = await api("POST", `/api/events/${ev.id}/holds`, { token: b.token, body: { seats: 1 } });
    assert.equal(blocked.status, 409);

    // Simulate the TTL passing.
    await pool.query("UPDATE holds SET expires_at = now() - interval '1 second' WHERE id = $1", [h.body.hold.id]);

    const view = await api("GET", `/api/events/${ev.id}`, { token: b.token });
    assert.equal(view.body.event.available, 2);
    assert.equal(view.body.event.reconciled, true);

    const late = await api("POST", `/api/holds/${h.body.hold.id}/confirm`, {
      token: a.token, headers: { "Idempotency-Key": "late-1" } });
    assert.equal(late.status, 410);

    const now = await api("POST", `/api/events/${ev.id}/holds`, { token: b.token, body: { seats: 2 } });
    assert.equal(now.status, 201);
  });

  test("the background sweeper expires holds without any request", async () => {
    const { sweepExpired } = require("../src/inventory");
    const org = await makeUser("organiser");
    const a = await makeUser();
    const ev = await makeEvent(org, 3);
    const h = await api("POST", `/api/events/${ev.id}/holds`, { token: a.token, body: { seats: 3 } });
    await pool.query("UPDATE holds SET expires_at = now() - interval '1 second' WHERE id = $1", [h.body.hold.id]);
    await sweepExpired(); // what the interval in server.js runs
    const { rows } = await pool.query("SELECT status FROM holds WHERE id = $1", [h.body.hold.id]);
    assert.equal(rows[0].status, "EXPIRED");
    assert.equal((await ledger(ev.id)).available, 3);
  });

  test("two sweeps at once never return the same seats twice", async () => {
    const { sweepExpired } = require("../src/inventory");
    const org = await makeUser("organiser");
    const a = await makeUser();
    const ev = await makeEvent(org, 4);
    await api("POST", `/api/events/${ev.id}/holds`, { token: a.token, body: { seats: 4 } });
    await pool.query("UPDATE holds SET expires_at = now() - interval '1 second' WHERE event_id = $1", [ev.id]);
    await Promise.all(Array.from({ length: 10 }, () => sweepExpired(ev.id)));
    const l = await ledger(ev.id);
    assert.equal(l.available, 4); // the CHECK would also have failed at 8
    assert.ok(reconciled(l));
  });
});

describe("G3 - confirm is idempotent", () => {
  test("retrying with the same key returns the same booking", async () => {
    const org = await makeUser("organiser");
    const a = await makeUser();
    const ev = await makeEvent(org, 5);
    const h = await api("POST", `/api/events/${ev.id}/holds`, { token: a.token, body: { seats: 2 } });
    const opts = { token: a.token, headers: { "Idempotency-Key": "key-abc" } };

    const first = await api("POST", `/api/holds/${h.body.hold.id}/confirm`, opts);
    const second = await api("POST", `/api/holds/${h.body.hold.id}/confirm`, opts);
    assert.equal(first.status, 201);
    assert.equal(second.status, 200);
    assert.equal(second.body.replayed, true);
    assert.equal(first.body.booking.id, second.body.booking.id);

    const { rows } = await pool.query("SELECT count(*)::int n FROM bookings WHERE hold_id = $1", [h.body.hold.id]);
    assert.equal(rows[0].n, 1);
    const l = await ledger(ev.id);
    assert.deepEqual([l.booked, l.held, l.available], [2, 0, 3]);
  });

  test("30 concurrent retries of one confirm create exactly one booking", async () => {
    const org = await makeUser("organiser");
    const a = await makeUser();
    const ev = await makeEvent(org, 5);
    const h = await api("POST", `/api/events/${ev.id}/holds`, { token: a.token, body: { seats: 1 } });
    const results = await Promise.all(Array.from({ length: 30 }, () =>
      api("POST", `/api/holds/${h.body.hold.id}/confirm`, {
        token: a.token, headers: { "Idempotency-Key": "storm-1" } })));

    assert.ok(results.every((r) => r.status === 200 || r.status === 201), JSON.stringify(results.map((r) => r.status)));
    assert.equal(results.filter((r) => r.status === 201).length, 1);
    assert.equal(new Set(results.map((r) => r.body.booking.id)).size, 1);
    const { rows } = await pool.query("SELECT count(*)::int n FROM bookings WHERE event_id = $1", [ev.id]);
    assert.equal(rows[0].n, 1);
  });

  test("a key reused for a different hold is refused; a 2nd key on a confirmed hold is refused", async () => {
    const org = await makeUser("organiser");
    const a = await makeUser();
    const ev = await makeEvent(org, 5);
    const h1 = await api("POST", `/api/events/${ev.id}/holds`, { token: a.token, body: { seats: 1 } });
    const h2 = await api("POST", `/api/events/${ev.id}/holds`, { token: a.token, body: { seats: 1 } });
    await api("POST", `/api/holds/${h1.body.hold.id}/confirm`, { token: a.token, headers: { "Idempotency-Key": "k1" } });

    const reuse = await api("POST", `/api/holds/${h2.body.hold.id}/confirm`, { token: a.token, headers: { "Idempotency-Key": "k1" } });
    assert.equal(reuse.status, 422);
    const otherKey = await api("POST", `/api/holds/${h1.body.hold.id}/confirm`, { token: a.token, headers: { "Idempotency-Key": "k2" } });
    assert.equal(otherKey.status, 409);
    const missing = await api("POST", `/api/holds/${h2.body.hold.id}/confirm`, { token: a.token });
    assert.equal(missing.status, 400);
  });
});

describe("G4 - owners only", () => {
  test("another user cannot confirm or cancel my hold or booking", async () => {
    const org = await makeUser("organiser");
    const owner = await makeUser();
    const thief = await makeUser();
    const ev = await makeEvent(org, 5);
    const h1 = await api("POST", `/api/events/${ev.id}/holds`, { token: owner.token, body: { seats: 1 } });
    const h2 = await api("POST", `/api/events/${ev.id}/holds`, { token: owner.token, body: { seats: 1 } });

    const steal = await api("POST", `/api/holds/${h1.body.hold.id}/confirm`, {
      token: thief.token, headers: { "Idempotency-Key": "t1" } });
    assert.equal(steal.status, 403);
    const cancelHold = await api("POST", `/api/holds/${h1.body.hold.id}/cancel`, { token: thief.token });
    assert.equal(cancelHold.status, 403);

    const booked = await api("POST", `/api/holds/${h2.body.hold.id}/confirm`, {
      token: owner.token, headers: { "Idempotency-Key": "o1" } });
    const cancelBooking = await api("POST", `/api/bookings/${booked.body.booking.id}/cancel`, { token: thief.token });
    assert.equal(cancelBooking.status, 403);

    // Nothing changed for the owner.
    const { rows } = await pool.query("SELECT status FROM holds WHERE id = $1", [h1.body.hold.id]);
    assert.equal(rows[0].status, "ACTIVE");
    const mine = await api("GET", "/api/me/bookings", { token: thief.token });
    assert.equal(mine.body.holds.length + mine.body.bookings.length, 0);
  });

  test("unauthenticated and non-organiser requests are refused", async () => {
    const u = await makeUser();
    assert.equal((await api("GET", "/api/events")).status, 401);
    assert.equal((await api("GET", "/api/events", { token: "garbage" })).status, 401);
    const r = await api("POST", "/api/events", { token: u.token, body: { name: "x", capacity: 5 } });
    assert.equal(r.status, 403);
  });

  test("bad ids give 404, not a server error", async () => {
    const u = await makeUser();
    assert.equal((await api("POST", "/api/holds/not-a-uuid/cancel", { token: u.token })).status, 404);
    assert.equal((await api("POST", "/api/holds/00000000-0000-0000-0000-000000000000/cancel", { token: u.token })).status, 404);
    assert.equal((await api("GET", "/api/events/abc", { token: u.token })).status, 404);
    assert.equal((await api("POST", "/api/events/999999/holds", { token: u.token, body: { seats: 1 } })).status, 404);
  });
});

describe("G5 - the books reconcile", () => {
  test("cancel returns seats; a mixed concurrent workload always reconciles", async () => {
    const org = await makeUser("organiser");
    const ev = await makeEvent(org, 20);
    const users = await Promise.all(Array.from({ length: 40 }, () => makeUser()));

    // Everyone tries to hold 1-3 seats at once.
    const holds = await Promise.all(users.map((u, i) =>
      api("POST", `/api/events/${ev.id}/holds`, { token: u.token, body: { seats: (i % 3) + 1 } })
        .then((r) => ({ u, r }))));
    const won = holds.filter((x) => x.r.status === 201);
    assert.ok(won.reduce((s, x) => s + x.r.body.hold.seats, 0) <= 20);

    // Concurrently: a third confirm, a third cancel, a third expire; plus new hold attempts.
    const ops = won.map(({ u, r }, i) => {
      const id = r.body.hold.id;
      if (i % 3 === 0) return api("POST", `/api/holds/${id}/confirm`, { token: u.token, headers: { "Idempotency-Key": "mix-" + id } });
      if (i % 3 === 1) return api("POST", `/api/holds/${id}/cancel`, { token: u.token });
      return pool.query("UPDATE holds SET expires_at = now() - interval '1 second' WHERE id = $1", [id]);
    });
    const late = users.map((u) => api("POST", `/api/events/${ev.id}/holds`, { token: u.token, body: { seats: 1 } }));
    await Promise.all([...ops, ...late]);

    const view = await api("GET", `/api/events/${ev.id}`, { token: org.token });
    const e = view.body.event;
    assert.equal(e.reconciled, true, JSON.stringify(e));
    assert.ok(e.held + e.booked <= e.capacity);
    assert.ok(e.available >= 0);

    // Cancelling a booking gives its seats back.
    const confirmed = await pool.query("SELECT * FROM bookings WHERE event_id = $1 AND status = 'CONFIRMED' LIMIT 1", [ev.id]);
    if (confirmed.rows[0]) {
      const b = confirmed.rows[0];
      const owner = users.find((u) => String(u.id) === String(b.user_id));
      const before = (await ledger(ev.id)).available;
      const c = await api("POST", `/api/bookings/${b.id}/cancel`, { token: owner.token });
      assert.equal(c.status, 200);
      assert.equal((await ledger(ev.id)).available, before + b.seats);
      const again = await api("POST", `/api/bookings/${b.id}/cancel`, { token: owner.token });
      assert.equal(again.status, 409);
      assert.equal((await ledger(ev.id)).available, before + b.seats);
    }
    assert.ok(reconciled(await ledger(ev.id)));
  });
});

describe("Seat map - numbered seats", () => {
  test("50 users click the SAME seat at once: exactly one gets it", async () => {
    const org = await makeUser("organiser");
    const ev = await makeEvent(org, 36);
    const users = await Promise.all(Array.from({ length: 50 }, () => makeUser()));
    const results = await Promise.all(users.map((u) =>
      api("POST", `/api/events/${ev.id}/holds`, { token: u.token, body: { seats: [7] } })));
    assert.equal(results.filter((r) => r.status === 201).length, 1);
    const lost = results.filter((r) => r.status === 409);
    assert.equal(lost.length, 49);
    assert.ok(lost.every((r) => r.body.error.code === "SEAT_TAKEN"), JSON.stringify(lost[0].body));
    const l = await ledger(ev.id);
    assert.deepEqual([l.held, l.available, l.claimed], [1, 35, 1]);
    assert.ok(reconciled(l));
  });

  test("overlapping multi-seat requests never share a seat", async () => {
    const org = await makeUser("organiser");
    const ev = await makeEvent(org, 8);
    const users = await Promise.all(Array.from({ length: 40 }, () => makeUser()));
    const picks = [[1, 2], [2, 3], [3, 4], [4, 5], [5, 6], [6, 7], [7, 8], [8, 1]];
    const results = await Promise.all(users.map((u, i) =>
      api("POST", `/api/events/${ev.id}/holds`, { token: u.token, body: { seats: picks[i % picks.length] } })));
    const won = results.filter((r) => r.status === 201).flatMap((r) => r.body.hold.seatNumbers);
    assert.equal(new Set(won).size, won.length, "a seat was given twice: " + won);
    assert.ok(results.every((r) => r.status === 201 || r.status === 409));
    assert.ok(reconciled(await ledger(ev.id)));
  });

  test("a seat comes back after cancel, booking cancel, and expiry", async () => {
    const org = await makeUser("organiser");
    const a = await makeUser();
    const b = await makeUser();
    const ev = await makeEvent(org, 10);
    const hold = (u, seats) => api("POST", `/api/events/${ev.id}/holds`, { token: u.token, body: { seats } });

    // cancel hold
    let h = await hold(a, [5]);
    assert.equal((await hold(b, [5])).status, 409);
    await api("POST", `/api/holds/${h.body.hold.id}/cancel`, { token: a.token });
    h = await hold(b, [5]);
    assert.equal(h.status, 201);

    // confirm, then cancel booking
    const c = await api("POST", `/api/holds/${h.body.hold.id}/confirm`, { token: b.token, headers: { "Idempotency-Key": "s5" } });
    assert.deepEqual(c.body.booking.seatNumbers, [5]);
    assert.equal((await hold(a, [5])).status, 409);
    await api("POST", `/api/bookings/${c.body.booking.id}/cancel`, { token: b.token });

    // expiry
    h = await hold(a, [5]);
    assert.equal(h.status, 201);
    await pool.query("UPDATE holds SET expires_at = now() - interval '1 second' WHERE id = $1", [h.body.hold.id]);
    assert.equal((await hold(b, [5])).status, 201);
    assert.ok(reconciled(await ledger(ev.id)));
  });

  test("seat map shows held/booked/mine without revealing who", async () => {
    const org = await makeUser("organiser");
    const a = await makeUser();
    const b = await makeUser();
    const ev = await makeEvent(org, 4);
    const h = await api("POST", `/api/events/${ev.id}/holds`, { token: a.token, body: { seats: [1, 2] } });
    await api("POST", `/api/holds/${h.body.hold.id}/confirm`, { token: a.token, headers: { "Idempotency-Key": "m1" } });
    await api("POST", `/api/events/${ev.id}/holds`, { token: b.token, body: { seats: [4] } });

    const asA = (await api("GET", `/api/events/${ev.id}`, { token: a.token })).body.seats;
    assert.deepEqual(asA.map((s) => [s.no, s.state, s.mine]),
      [[1, "booked", true], [2, "booked", true], [3, "free", false], [4, "held", false]]);
    const asB = (await api("GET", `/api/events/${ev.id}`, { token: b.token })).body.seats;
    assert.deepEqual(asB.map((s) => s.mine), [false, false, false, true]);
    assert.ok(asB.every((s) => Object.keys(s).sort().join() === "mine,no,state"));
  });

  test("bad seat numbers are rejected without touching inventory", async () => {
    const org = await makeUser("organiser");
    const a = await makeUser();
    const ev = await makeEvent(org, 6);
    for (const seats of [[], [0], [7], [2, 2], [1.5], ["3"], Array.from({ length: 11 }, (_, i) => i + 1)]) {
      const r = await api("POST", `/api/events/${ev.id}/holds`, { token: a.token, body: { seats } });
      assert.equal(r.status, 400, JSON.stringify(seats));
    }
    const l = await ledger(ev.id);
    assert.deepEqual([l.available, l.claimed], [6, 0]);
  });

  test("trip details are validated", async () => {
    const org = await makeUser("organiser");
    const post = (body) => api("POST", "/api/events", { token: org.token, body: { name: "Orange Travels", capacity: 36, ...body } });
    assert.equal((await post({ from: "Kadapa", to: "kadapa" })).status, 400);
    assert.equal((await post({ busType: "Rocket" })).status, 400);
    assert.equal((await post({ fare: -5 })).status, 400);
    assert.equal((await post({ capacity: 61 })).status, 400);
    const ok = await post({ from: "Kadapa", to: "Hyderabad", busType: "AC Sleeper", fare: 1200, startsAt: "2026-12-10T21:00:00+05:30" });
    assert.equal(ok.status, 201);
    assert.deepEqual([ok.body.event.from, ok.body.event.to, ok.body.event.busType, ok.body.event.fare], ["Kadapa", "Hyderabad", "AC Sleeper", 1200]);
  });
});
