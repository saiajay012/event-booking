# PROMPTS.md — where the AI was wrong and what I did about it

This file documents the AI-assisted development process: what I asked, what Claude got wrong, and what I had to fix or push back on.

---

## Round 1 — Initial design

**Prompt:** "Design a booking backend for limited-capacity bus trips. Each trip has a fixed seat count. Users hold specific seats, confirm before the timer runs out, or the hold expires and those seats go back on sale."

**What Claude produced:** A reasonable schema with `users`, `events`, `holds`, `bookings`. It put `available` as a computed column on a view.

**What was wrong:**
Claude's first version computed `available` on the fly from a view rather than keeping a counter on the `events` row. That means two concurrent `SELECT available` calls both see the same number, both proceed, and you've oversold. A live counter that is updated by a conditional `UPDATE … WHERE available >= N` is the only way to get a row lock at decrement time.

**Fix:** I pushed back and asked for a denormalised `available` integer column on `events`, updated with `UPDATE events SET available = available - N WHERE id = $1 AND available >= N`. Added the `CHECK (available >= 0 AND available <= capacity)` constraint as a last-resort backstop. Claude accepted this and rewrote the hold path.

---

## Round 2 — Seat numbers

**Prompt:** "Users should be able to pick specific seat numbers, not just a count. Add a seat map to the trip page."

**What Claude produced:** It added `seat_numbers INT[]` to `holds` and `bookings`, and a `seat_claims` table.

**What was wrong:**
The first version of `createHold` checked for conflicts with `SELECT … FOR UPDATE` on `seat_claims` and then inserted. That's a check-then-act pattern: two transactions can both pass the `SELECT` before either inserts. The PRIMARY KEY on `(event_id, seat_no)` is what makes it safe, not the prior check.

**Fix:** Removed the `SELECT … FOR UPDATE` pre-check. The `INSERT INTO seat_claims` will raise `23505` on a clash, the transaction rolls back (including the `available` decrement), and the caller gets a `409 SEAT_TAKEN`. I verified this by reading the final code and tracing both paths.

---

## Round 3 — Idempotent confirm

**Prompt:** "Confirm must be idempotent. The client sends an `Idempotency-Key` header. A retry must return the same booking, never create a second one."

**What Claude produced:** `UNIQUE (user_id, idempotency_key)` and `UNIQUE (hold_id)` on `bookings`. Concurrent retries retry on `23505`.

**What was wrong:**
The first draft read: "check for existing booking, if none, insert." But that's two statements with a gap — a concurrent request with the same key can pass the check and both try to insert. Claude's solution was to put everything in one transaction and retry on the unique-violation error. That's correct, but the code had the replay check (`findByKey`) only before the update, not after. If two requests arrive simultaneously, both miss the replay check (there's no booking yet), both update the hold, one wins the hold-row lock, the other's `UPDATE holds … WHERE status = 'ACTIVE'` returns 0 rows — but then it re-checks for a booking and finds the winner's committed row. I verified both branches (before and after the hold update) call `findByKey`.

**Fix:** No code change needed once I read it carefully — both branches were there. The issue I spotted in the first draft (missing the post-update replay check) had been fixed by the time I read the final version. Logged here because I nearly accepted the wrong version.

---

## Round 4 — G4 ownership

**Prompt:** "A user must only be able to confirm or cancel their own holds and bookings. Naming someone else's ID must be refused server-side."

**What Claude produced:** All inventory mutations include `AND user_id = $2` where `$2` is `req.user.id` from the verified JWT.

**What was right:** The user id never comes from the request body, only from the token. Claude got this right immediately and added the comment `// The user id comes ONLY from the verified token, never from the request body (G4)`.

**What I checked anyway:** I read `src/auth.js` to confirm `requireAuth` populates `req.user` from `jwt.verify()` output, not from any header or body field. Confirmed.

---

## Round 5 — Docker vs cloud database

**Prompt:** "How should I deploy this?"

**What Claude suggested first:** A `Dockerfile` and `docker-compose.yml` with a local Postgres container.

**What was wrong:** A local Postgres container resets on restart. The spec says "use a real database, not in-memory state that resets." Also, Docker containers add complexity I don't need for a Render deploy.

**Fix:** Switched to Neon (serverless Postgres). The only configuration is a `DATABASE_URL`. Deleted `Dockerfile` and `docker-compose.yml`. Added `render.yaml` as a deploy blueprint. The schema runs idempotently on every startup via `src/db.js → migrate()`, so there's no migration step.

---

## Round 6 — Load test

**Prompt:** "Write a load test that fires N concurrent hold requests at a single trip and verifies the oversell guarantee."

**What Claude produced:** `scripts/load-test.js` using `Promise.all` to fire concurrent requests.

**What was wrong:** The script was useful during development but hardcoded a local URL and test credentials. Left in the repo during development, removed before submission to keep the repo clean. The guarantee it was testing (G1) is enforced at the database level, not by the test itself.

---

## Round 7 — Sweeper correctness

**Prompt:** "Make sure expired holds release their seats atomically."

**What Claude produced:** A CTE: `UPDATE holds … RETURNING id, event_id, seats` → `DELETE FROM seat_claims` → `UPDATE events SET available = available + seats`.

**What I verified:** All three operations are in one SQL statement (one CTE), so they commit or rollback together. A hold can only be expired once because the `UPDATE` has `WHERE status = 'ACTIVE'`. The advisory lock (`pg_try_advisory_xact_lock(777001)`) means only one sweeper instance runs at a time across replicas.

**What was fine:** No correction needed. I read and understood the query before accepting it.

---

## Round 8 — Clock skew on hold countdowns

**Prompt:** "The hold countdown shows wrong times when the client's clock is off."

**What Claude produced:** The server returns `serverTime` alongside `expiresAt` in every hold response. The client stores `clockOffset = serverTime - Date.now()` and uses it in `secondsLeft()`.

**What I checked:** The `server_time` column is `now() AS server_time` in the `INSERT … RETURNING` query, so it's the transaction commit time, which is accurate. The client only updates `clockOffset` when it receives a fresh hold, not on every API call, which is good — it doesn't thrash.

---

## Summary: patterns I watched for

1. **Check-then-act on shared state** — always pushed for a single conditional `UPDATE` or a database constraint to close the gap.
2. **User id from request body** — always confirmed the id comes from the verified token only.
3. **Computed availability** — rejected views-only solutions; insisted on a denormalised counter with a constraint.
4. **Idempotency gaps** — read the confirm path in full to verify both the before-insert and after-insert replay paths.
5. **Local state that resets** — rejected Docker-local Postgres; used Neon.
