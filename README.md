# Pvt Travels — Bus Seat Booking

A booking backend for limited-capacity bus trips: holds with a 2-minute TTL, seat-level conflict detection, idempotent confirm, and no oversell — ever.

## Live app

Deployed on Render: https://event-booking-latest.onrender.com

## What it does

| Feature | Detail |
|---------|--------|
| Accounts | Sign up / log in. Two roles: **user** (book seats) and **organiser** (add trips). |
| Browse trips | Search by route, date, bus type. Live availability refreshes every 5 s. |
| Hold seats | Pick exact seat numbers on a visual seat map. Hold lasts 2 minutes (configurable). |
| Confirm booking | Idempotent: send an `Idempotency-Key` header; a retry returns the same booking. |
| Cancel / expire | Cancelling or letting a hold expire returns seats to the pool immediately. |
| My bookings | Lists all your holds and confirmed tickets with a PNR and seat numbers. |

## The five guarantees

| # | Guarantee | How it's enforced |
|---|-----------|-------------------|
| G1 | No oversell | `UPDATE events SET available = available - N WHERE available >= N` + `CHECK (available >= 0)` on the row. Two concurrent requests queue on the row lock; one loses. Seat-level: `PRIMARY KEY (event_id, seat_no)` on `seat_claims`. |
| G2 | Holds self-expire | Background sweeper + lazy sweep on every read/hold. Single CTE: `UPDATE holds … RETURNING` → `DELETE FROM seat_claims` → `UPDATE events`. |
| G3 | Idempotent confirm | `UNIQUE (user_id, idempotency_key)` and `UNIQUE (hold_id)` on `bookings`. Concurrent retries: first one wins, others find the committed row and return it. |
| G4 | Owners only | User id comes from the verified JWT, never from the request body. All inventory mutations add `AND user_id = $2` to the `WHERE` clause. |
| G5 | Books reconcile | `event_ledger` view recomputes `held + booked + available` from raw rows. Every event response includes `reconciled: true/false`. |

## Stack

- **Runtime**: Node.js 20 + Express 5
- **Database**: Neon (serverless Postgres) — a single `DATABASE_URL` is all that's needed
- **Auth**: JWT (bcryptjs for hashing)
- **Hosting**: Render (free tier, Singapore region)

## Running locally

```bash
# 1. Clone
git clone https://github.com/yourusername/event-booking.git
cd event-booking

# 2. Install
npm ci

# 3. Configure
cp .env.example .env
# Edit .env: set DATABASE_URL to a Postgres connection string
# (Neon free tier works; so does any local Postgres)

# 4. Start
npm run dev      # node --watch
# or
npm start
```

The server runs on http://localhost:3000. It applies the schema automatically on startup (`src/schema.sql` is idempotent).

## Environment variables

| Variable | Required | Default | Notes |
|----------|----------|---------|-------|
| `DATABASE_URL` | Yes | — | Postgres connection string |
| `JWT_SECRET` | Yes (prod) | insecure dev value | At least 32 random bytes |
| `PORT` | No | 3000 | |
| `HOLD_TTL_SECONDS` | No | 120 | Seconds before an unconfirmed hold expires |
| `MAX_SEATS_PER_HOLD` | No | 10 | Max seats a user can hold in one request |
| `SWEEP_INTERVAL_MS` | No | 5000 | Background sweeper interval |
| `PG_POOL_MAX` | No | 10 | Postgres connection pool size |

## Project layout

```
src/
  schema.sql      — idempotent DDL; runs on every start
  db.js           — pg Pool, tx() helper with deadlock retry
  auth.js         — JWT sign/verify, requireAuth middleware
  errors.js       — AppError and shorthand helpers
  inventory.js    — ALL seat math: createHold, confirmHold, cancelHold, cancelBooking, sweeper
  app.js          — Express app factory
  server.js       — startup: migrate → sweeper → listen
  routes/
    auth.js       — POST /api/auth/signup, /login, GET /api/auth/me
    events.js     — GET/POST /api/events, GET /api/events/:id, POST /api/events/:id/holds
    me.js         — POST /api/holds/:id/confirm|cancel, POST /api/bookings/:id/cancel, GET /api/me/bookings
    format.js     — formatHold, formatBooking serialisers
public/
  index.html      — single HTML shell
  app.js          — vanilla-JS SPA (~500 lines)
  style.css       — styles
render.yaml       — Render deploy blueprint
```

## Deploying to Render

1. Fork / push this repo.
2. Go to Render → New → Blueprint → pick this repo.
3. Render reads `render.yaml`. When prompted, paste your Neon `DATABASE_URL`.
4. `JWT_SECRET` is auto-generated.
5. First deploy runs `npm ci --omit=dev` then `npm start`. The schema is applied automatically.
