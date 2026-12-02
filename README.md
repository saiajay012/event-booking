# Pvt Travels - bus seat booking (fair seats, no oversell)

A booking backend plus web UI for **bus trips** - the "limited-capacity event" from the brief.
An operator adds a trip (From → To, departure, bus type, fare, number of seats). Passengers pick
**numbered seats on a seat map** (L/U berths for sleepers), **hold** them for 2 minutes,
**confirm** the hold into a ticket with an idempotency key, or **cancel**. Lapsed holds release
their seats automatically.

In the code and API a trip is called an `event`, matching the brief.

- **Live app:** `<your Render URL>`
- **Stack:** Node.js 22 · Express 5 · PostgreSQL 16 · plain HTML/JS frontend · `node:test`

---

## How each guarantee is met

| Gate | How | Where |
|---|---|---|
| **G1 No oversell** | **Two database guarantees in one transaction.** (a) *Seat count:* every hold is one conditional statement: `UPDATE events SET available = available - n WHERE id = $1 AND available >= n RETURNING ...`. 0 rows affected → `409 NOT_ENOUGH_SEATS`. Concurrent requests queue on the event's row lock and each re-checks the condition against the latest committed value. A `CHECK (available >= 0 AND available <= capacity)` constraint backs this up - the database rejects an oversell even if application code is wrong. (b) *Seat numbers:* each taken seat is a row in `seat_claims` with `PRIMARY KEY (event_id, seat_no)`, so the same seat can never be stored twice - a clash raises a unique violation, the whole transaction (including the counter) rolls back, and the user gets `409 SEAT_TAKEN`. | `src/inventory.js` → `createHold`, `src/schema.sql` |
| **G2 Holds expire** | Holds store `expires_at`. A single statement flips lapsed `ACTIVE` holds to `EXPIRED` **and** adds their seats back to `available` (data-modifying CTE, so both happen or neither). The same statement deletes their `seat_claims` rows so the seats show as free on the map. It runs **lazily** before every read / hold, and from a **background sweeper** every 5 s. `WHERE status = 'ACTIVE'` means a hold can be expired only once, even with many sweepers running together. Confirm also checks `expires_at > now()`, so a lapsed hold can't be confirmed even before the sweeper reaches it. | `sweepExpired`, `startSweeper` |
| **G3 Idempotent confirm** | Client sends `Idempotency-Key`. `UNIQUE (user_id, idempotency_key)` and `UNIQUE (hold_id)` on `bookings` make a second booking impossible. The hold's status moves `ACTIVE → CONFIRMED` with a conditional UPDATE, so concurrent retries serialize on the hold row; the losers then find the committed booking and return it (`200`, `replayed: true`). Same key for a different hold → `422`. | `confirmHold` |
| **G4 Owners only** | The user id comes only from the verified JWT. Every confirm/cancel is `UPDATE ... WHERE id = $1 AND user_id = $2`, so another user's id matches 0 rows → `403`. "My bookings" queries filter by the token's user id. | `inventory.js`, `routes/me.js` |
| **G5 Books reconcile** | `event_ledger` view recounts `held` (ACTIVE holds) and `booked` (CONFIRMED bookings) from the raw rows in one snapshot. It also counts `claimed` seats on the seat map. Every trip response includes `capacity, held, booked, available, reconciled`, where `reconciled` is true only if `available == capacity - held - booked` **and** `claimed == held + booked`. Tests assert this after concurrent mixed workloads. | `schema.sql`, `routes/events.js` |

### Seat lifecycle

```
             hold (available -= n)
  [free] ───────────────────────────▶ HOLD ACTIVE ──confirm──▶ HOLD CONFIRMED + BOOKING CONFIRMED
     ▲                                  │    │                                   │
     │      cancel (available += n)     │    │ TTL lapses (available += n)       │ cancel (available += n)
     └──────────────────────────────────┴────┴───────────────────────────────────┘
                                     HOLD CANCELLED / EXPIRED           BOOKING CANCELLED
```

Confirming does **not** touch `available`: the seats were already taken out when the hold was made.

### Why a counter + conditional UPDATE (and not "count, then insert")
A naive version reads the free seats, checks `if (free >= n)` in JavaScript, then inserts. Two
requests can both read "1 free" and both insert. Here the check and the decrement are one atomic
statement inside Postgres, and the CHECK constraint is a second line of defence.

---

## API

All routes except signup/login need `Authorization: Bearer <token>`. Errors are
`{ "error": { "code": "...", "message": "..." } }`.

| Method | Path | Notes |
|---|---|---|
| POST | `/api/auth/signup` | `{ name, email, password, role? }` - `role: "organiser"` to create events |
| POST | `/api/auth/login` | `{ email, password }` → `{ token, user }` |
| GET | `/api/auth/me` | current user |
| GET | `/api/events` | list with live `available / held / booked` |
| POST | `/api/events` | operator only. `{ name, from, to, startsAt, busType, fare, capacity (1-60), venue? }` |
| GET | `/api/events/:id` | one trip + ledger + `seats: [{ no, state: free/held/booked, mine }]` (never reveals who) |
| POST | `/api/events/:id/holds` | `{ seats: [3, 4] }` picks those seats, or `{ seats: 2 }` auto-assigns the lowest free ones → `201 { hold }` with `seatNumbers`, `expiresAt`, `serverTime` · `409 SEAT_TAKEN` / `409 NOT_ENOUGH_SEATS` |
| POST | `/api/holds/:id/confirm` | header `Idempotency-Key` required → `201` new / `200` replay · `410` expired · `403` not yours · `422` key reused |
| POST | `/api/holds/:id/cancel` | release a hold → seats back |
| POST | `/api/bookings/:id/cancel` | cancel a booking → seats back |
| GET | `/api/me/bookings` | the caller's own `{ holds, bookings }` |
| GET | `/api/health` | DB ping |

---

## Run locally

**With Docker:** `docker compose up --build` → http://localhost:3000

**Without Docker** (needs Node 20+ and a Postgres 13+ database):
```bash
npm install
cp .env.example .env        # edit DATABASE_URL
export $(grep -v '^#' .env | xargs)
npm start                   # creates the tables on first start
```

## Tests

```bash
createdb booking_test                     # a throwaway database - tests TRUNCATE it
TEST_DATABASE_URL=postgres://.../booking_test npm test
```
22 tests against real Postgres over real HTTP, including: 100 users racing for 10 seats,
**50 users clicking the same seat number at once (exactly 1 wins)**, overlapping multi-seat
picks never sharing a seat, seats freed by cancel / ticket cancel / expiry, the seat map not
leaking other users, multi-seat races, the CHECK constraint, TTL expiry (lazy and sweeper), 10 concurrent sweeps,
30 concurrent confirm retries with one key, key reuse, cross-user confirm/cancel, and a mixed
concurrent workload that must reconcile.

## Load test a running server

```bash
BASE_URL=https://<your-app>.onrender.com USERS=200 CAPACITY=50 npm run loadtest
```
Signs up 200 users, fires 200 simultaneous holds at a 50-seat event, then confirms every
winning hold 3× in parallel with the same key. Checks: exactly 50 holds, 50 bookings, 0
available, reconciled.

## Deploy (Render + Neon, both free)

1. **Database:** create a project on [neon.tech](https://neon.tech) (region: Singapore), copy the connection string.
2. **App:** push this repo to GitHub. On [render.com](https://render.com): **New → Blueprint** → pick the repo
   (it reads `render.yaml`). Paste the Neon string as `DATABASE_URL`. `JWT_SECRET` is generated for you.
3. Open the URL, sign up as an organiser, create an event. Run the load test against it.

Free Render services sleep after ~15 min idle; the first request then takes ~30-50 s.

## Configuration

| Env var | Default | |
|---|---|---|
| `DATABASE_URL` | - | required |
| `JWT_SECRET` | dev value | **required in production** |
| `HOLD_TTL_SECONDS` | 120 | hold lifetime |
| `MAX_SEATS_PER_HOLD` | 10 | N in "hold 1 to N seats" |
| `SWEEP_INTERVAL_MS` | 5000 | background expiry |
| `PG_POOL_MAX` | 10 | DB connections per instance |

## Decisions and trade-offs

- **Counter + seat claims.** The counter answers "how many are left" in one row and is what the CHECK constraint protects; `seat_claims` answers "which seat" and is protected by its primary key. Both change in the same transaction, and `reconciled` checks they agree.
- **Lock order** is always hold → trip → seat claims, so cancels and new holds don't deadlock each other; any deadlock Postgres still detects is retried.
- **Hot row.** All holds for one event serialize on that event's row. That is what makes it correct; Postgres handles thousands of these short updates per second, which is plenty for one event's rush.
- **403 vs 404** for someone else's hold: I return 403 so the refusal is explicit. A stricter API would return 404 to avoid revealing that the id exists (ids are random UUIDs, so guessing is impractical either way).
- **Anyone can sign up as an organiser** - fine for a demo; a real system would approve organisers.
- **Retries:** deadlocks / serialization failures (`40P01`, `40001`) are retried up to 3× in `src/db.js`.
