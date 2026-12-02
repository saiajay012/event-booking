#!/usr/bin/env node
/**
 * Fire concurrent hold + confirm requests at ONE event on a running server and count.
 *
 *   BASE_URL=https://your-app.onrender.com USERS=200 CAPACITY=50 node scripts/load-test.js
 *
 * Passes when: successful holds == capacity, nothing over capacity, retried confirms make
 * exactly one booking each, and the event's numbers reconcile.
 */
const BASE = (process.env.BASE_URL || "http://localhost:3000").replace(/\/$/, "");
const USERS = Number(process.env.USERS || 200);
const CAPACITY = Number(process.env.CAPACITY || 50);
const RETRIES = Number(process.env.CONFIRM_RETRIES || 3);
const run = Date.now();

async function call(method, path, token, body, headers = {}) {
  const res = await fetch(BASE + path, {
    method,
    headers: { "content-type": "application/json", ...(token ? { authorization: "Bearer " + token } : {}), ...headers },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, body: await res.json().catch(() => null) };
}

async function signup(i, role = "user") {
  const r = await call("POST", "/api/auth/signup", null, {
    name: `Load ${i}`, email: `load-${run}-${i}@example.test`, password: "password123", role,
  });
  if (r.status !== 201) throw new Error("signup failed: " + JSON.stringify(r.body));
  return r.body.token;
}

async function inBatches(n, size, fn) {
  const out = [];
  for (let i = 0; i < n; i += size) {
    out.push(...(await Promise.all(Array.from({ length: Math.min(size, n - i) }, (_, k) => fn(i + k)))));
  }
  return out;
}

(async () => {
  console.log(`Target ${BASE} - ${USERS} users racing for ${CAPACITY} seats`);
  const org = await signup("org", "organiser");
  const ev = await call("POST", "/api/events", org, { name: `Load test ${run}`, capacity: CAPACITY });
  const eventId = ev.body.event.id;
  const tokens = await inBatches(USERS, 25, (i) => signup(i));

  // 1) Everyone tries to hold 1 seat at the same instant.
  const t0 = Date.now();
  const holds = await Promise.all(tokens.map((t) => call("POST", `/api/events/${eventId}/holds`, t, { seats: 1 })));
  const ok = holds.filter((r) => r.status === 201);
  const codes = holds.reduce((m, r) => ((m[r.status] = (m[r.status] || 0) + 1), m), {});
  console.log(`holds: ${ok.length} succeeded in ${Date.now() - t0} ms, status codes`, codes);

  // 2) Each winner confirms RETRIES times in parallel with the same key.
  const winners = holds.map((r, i) => ({ r, t: tokens[i] })).filter((x) => x.r.status === 201);
  const confirms = await Promise.all(winners.map(({ r, t }) => {
    const key = "load-" + r.body.hold.id;
    return Promise.all(Array.from({ length: RETRIES }, () =>
      call("POST", `/api/holds/${r.body.hold.id}/confirm`, t, null, { "Idempotency-Key": key })));
  }));
  const distinctPerHold = confirms.map((rs) => new Set(rs.map((x) => x.body?.booking?.id)).size);

  const final = (await call("GET", `/api/events/${eventId}`, org)).body.event;
  console.log("event:", final);

  const checks = {
    "exactly capacity holds succeeded": ok.length === CAPACITY,
    "no errors other than 201/409": Object.keys(codes).every((c) => c === "201" || c === "409"),
    "each retried confirm -> one booking id": distinctPerHold.every((n) => n === 1),
    "booked == capacity": final.booked === CAPACITY,
    "available == 0": final.available === 0,
    "reconciled": final.reconciled === true,
  };
  console.table(checks);
  process.exit(Object.values(checks).every(Boolean) ? 0 : 1);
})().catch((e) => { console.error(e); process.exit(1); });
