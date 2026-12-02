# Event Booking - fair seats, no oversell

A booking backend (plus a small web UI) for limited-capacity events - here themed as
private bus trips. Each event has a fixed number of seats. Users **hold** seats for a short
TTL, **confirm** the hold into a booking with an idempotency key, or **cancel**. Lapsed holds
release their seats automatically.

- **Live app:** `<your Render URL>`
- **Stack:** Node.js 22 · Express 5 · PostgreSQL 16 · plain HTML/JS frontend · `node:test`

---

## How each guarantee is met

| Gate | How | Where |
|---|---|---|
| **G1 No oversell** | Every hold is one conditional statement: `UPDATE events SET available = available - n WHERE id = $1 AND available >= n RETURNING ...`. 0 rows affected → `409 NOT_ENOUGH_SEATS`. Concurrent requests queue on the event's row lock and each re-checks the condition against the latest committed value. A `CHECK (available >= 0 AND available <= capacity)` constraint backs this up - the database rejects an oversell even if application code is wrong. | `src/inventory.js` → `createHold`, `src/schema.sql` |
| **G2 Holds expire** | Holds store `expires_at`. A single statement flips lapsed `ACTIVE` holds to `EXPIRED` **and** adds their seats back to `available` (data-modifying CTE, so both happen or neither). It runs **lazily** before every read / hold, and from a **background sweeper** every 5 s. `WHERE status = 'ACTIVE'` means a hold can be expired only once, even with many sweepers running together. Confirm also checks `expires_at > now()`, so a lapsed hold can't be confirmed even before the sweeper reaches it. | `sweepExpired`, `startSweeper` |
| **G3 Idempotent confirm** | Client sends `Idempotency-Key`. `UNIQUE (user_id, idempotency_key)` and `UNIQUE (hold_id)` on `bookings` make a second booking impossible. The hold's status moves `ACTIVE → CONFIRMED` with a conditional UPDATE, so concurrent retries serialize on the hold row; the losers then find the committed booking and return it (`200`, `replayed: true`). Same key for a different hold → `422`. | `confirmHold` |
| **G4 Owners only** | The user id comes only from the verified JWT. Every confirm/cancel is `UPDATE ... WHERE id = $1 AND user_id = $2`, so another user's id matches 0 rows → `403`. "My bookings" queries filter by the token's user id. | `inventory.js`, `routes/me.js` |
| **G5 Books reconcile** | `event_ledger` view recounts `held` (ACTIVE holds) and `booked` (CONFIRMED bookings) from the raw rows in one snapshot. Every event response includes `capacity, held, booked, available, reconciled`, where `reconciled = available == capacity - held - booked`. Tests assert this after concurrent mixed workloads. | `schema.sql`, `routes/events.js` |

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
| POST | `/api/events` | organiser only. `{ name, capacity, venue?, startsAt? }` |
| GET | `/api/events/:id` | one event + ledger |
| POST | `/api/events/:id/holds` | `{ seats: 1..10 }` → `201 { hold }` with `expiresAt`, `serverTime` · `409` not enough seats |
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
16 tests against real Postgres over real HTTP, including: 100 users racing for 10 seats,
multi-seat races, the CHECK constraint, TTL expiry (lazy and sweeper), 10 concurrent sweeps,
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

- **Seat counts, not numbered seats.** The brief is about capacity; a counter keeps the guarantee to one row. Numbered seats would use a `UNIQUE (event_id, seat_no)` constraint instead.
- **Hot row.** All holds for one event serialize on that event's row. That is what makes it correct; Postgres handles thousands of these short updates per second, which is plenty for one event's rush.
- **403 vs 404** for someone else's hold: I return 403 so the refusal is explicit. A stricter API would return 404 to avoid revealing that the id exists (ids are random UUIDs, so guessing is impractical either way).
- **Anyone can sign up as an organiser** - fine for a demo; a real system would approve organisers.
- **Retries:** deadlocks / serialization failures (`40P01`, `40001`) are retried up to 3× in `src/db.js`.
