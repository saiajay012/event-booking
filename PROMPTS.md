# PROMPTS.md

Notes written during development.

---

## 1. Project structure

**Prompt:** Create a project structure for a bus booking system.

The AI gave me a README with the stack (Node.js, Express, PostgreSQL, JWT) and split the routes into four separate files — `auth.js`, `events.js`, `me.js`, `format.js`. For an app this size that felt like unnecessary splitting. I merged everything into a single `routes.js`. Easier to follow, one file to read instead of four.

---

## 2. Files required for the project

**Prompt:** List the files required for this project including APIs and error handling.

The AI listed the usual suspects — `server.js`, `routes.js`, `db.js` — but also suggested a separate `middleware/` folder and individual error handler files. I kept error handling in a single `errors.js` with simple helper functions (`badRequest`, `notFound`, `forbidden`) instead. The AI also didn't mention `inventory.js` or `schema.sql` — I added those myself. The seat hold and expiry logic was complex enough to deserve its own file, and the schema needed to be version-controlled and auto-run on startup rather than applied manually.

Final structure:
```
src/
  server.js       — entry point, Express setup
  routes.js       — all API routes + response formatters
  inventory.js    — seat hold and booking logic
  auth.js         — JWT middleware
  errors.js       — error helpers
  db.js           — postgres pool + transactions
  schema.sql      — database tables
public/
  index.html      — frontend shell
  app.js          — frontend SPA (vanilla JS)
  style.css       — styles
```

---

## 3. Database and schema

**Prompt:** Create the database schema for a bus booking system.

The AI gave a basic schema with `users`, `events`, `holds`, and `bookings` tables. A few problems I caught:

- `events.available` had no constraints — a bad UPDATE could push it negative or above capacity. Added `CHECK (available >= 0 AND available <= capacity)`.
- There was no seat-level table, only a count. So two users holding the same physical seat number would not be caught. Added `seat_claims` with `PRIMARY KEY (event_id, seat_no)`.
- The `bookings` table had no uniqueness on `hold_id` — one hold could become multiple bookings. Added `UNIQUE (hold_id)`.
- No `idempotency_key` column on bookings. Added `UNIQUE (user_id, idempotency_key)`.

The schema runs automatically on startup via `migrate()` using an advisory lock so two instances starting together don't race on `CREATE`.

---

## 4. Guarantees check

**Prompt:** Check each of my guarantees — G1 through G5.

Went through each one against the actual code:

**G1 — No oversell:** The AI initially had an application-level check (read available, then update). Replaced with a single conditional `UPDATE events SET available = available - $2 WHERE id = $1 AND available >= $2`. If `rowCount` is 0, seats are gone. The `CHECK (available >= 0)` constraint is the final backstop. The `seat_claims` primary key catches physical seat conflicts.

**G2 — Holds expire:** The AI wrote two separate queries — mark expired, then restore seats. A crash between them loses seats permanently. Rewrote as a single CTE so both changes commit together. Added a background sweeper with a Postgres advisory lock so only one app instance sweeps at a time.

**G3 — Idempotent confirm:** The AI's first version checked for an existing booking then inserted — not in one transaction. Two concurrent retries could both pass the check and both insert. Wrapped in one transaction with `UNIQUE (user_id, idempotency_key)` and `UNIQUE (hold_id)`. A unique violation rolls back and retries; the second attempt finds the committed booking and returns it.

**G4 — Owners only:** The AI read the user id from `req.body`. Changed to read exclusively from the verified JWT. Every cancel/confirm UPDATE includes `WHERE id = $1 AND user_id = $2` — a mismatch matches zero rows and returns 403.

**G5 — Books reconcile:** Added the `event_ledger` view that independently computes `held`, `booked`, and `claimed` from raw rows. Returned with every event response so the numbers can be verified at any time.

---

## 5. Final check — what the app must do

**Prompt:** Check that my app covers everything the spec requires.

Went through the list one by one:

- **Accounts:** Sign up and log in both work. Passwords hashed with bcrypt, sessions via JWT.
- **Create an event:** Organiser role required. Name and capacity are mandatory. The AI initially allowed any user to create an event — added `requireOrganiser` middleware to enforce this server-side.
- **Browse:** `GET /api/events` lists all trips with live availability. Runs a sweep before responding so expired holds don't inflate the held count.
- **Hold:** `POST /api/events/:id/holds` accepts 1–N seats, returns the hold with `expiresAt` and `serverTime` so the frontend can show an accurate countdown even if the client clock is off.
- **Confirm:** `POST /api/holds/:id/confirm` requires an `Idempotency-Key` header. A retry returns the same booking. The AI initially made the key optional — made it required because without it idempotency cannot be guaranteed.
- **Cancel / expire:** Hold and booking cancel endpoints both return seats to inventory atomically. Expired holds are cleaned up by the sweeper and also lazily on every read.
- **My bookings:** `GET /api/me/bookings` returns the signed-in user's own holds and bookings. The AI initially returned all holds including other users' — fixed the query to filter by `user_id`.

Everything in the spec is covered.

---

## 6. Improve README and PROMPTS.md readability

**Prompt:** Improve the README and PROMPTS.md readability.

The AI's first README draft had no section order — stack, setup, and API were mixed without a clear flow. Reordered it: live demo first, then stack, setup, structure, API, features, guarantees, and deploy steps. Also removed two blank lines between sections that broke visual rhythm.

For PROMPTS.md the AI initially wrote everything as polished paragraphs, which didn't match the "written as you go" tone the spec asks for. Rewrote the entries to be shorter and more direct — closer to notes made in the moment than a report written after the fact.
