-- Schema is idempotent: it runs on every start-up (see src/db.js -> migrate()).

CREATE TABLE IF NOT EXISTS users (
  id            BIGSERIAL PRIMARY KEY,
  email         TEXT NOT NULL UNIQUE,
  name          TEXT NOT NULL,
  password_hash TEXT NOT NULL,
  role          TEXT NOT NULL DEFAULT 'user' CHECK (role IN ('user', 'organiser')),
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS events (
  id           BIGSERIAL PRIMARY KEY,
  organiser_id BIGINT NOT NULL REFERENCES users(id),
  name         TEXT NOT NULL,
  venue        TEXT,
  starts_at    TIMESTAMPTZ,
  capacity     INT NOT NULL CHECK (capacity > 0),
  -- Seats not covered by an ACTIVE hold or a CONFIRMED booking.
  -- Every change goes through a single conditional UPDATE (see src/inventory.js).
  available    INT NOT NULL,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  -- G1 backstop: even a buggy query can never push the counter below 0 or above capacity.
  CONSTRAINT available_in_range CHECK (available >= 0 AND available <= capacity)
);

CREATE TABLE IF NOT EXISTS holds (
  id         UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  event_id   BIGINT NOT NULL REFERENCES events(id),
  user_id    BIGINT NOT NULL REFERENCES users(id),
  seats      INT NOT NULL CHECK (seats > 0),
  status     TEXT NOT NULL DEFAULT 'ACTIVE'
             CHECK (status IN ('ACTIVE', 'CONFIRMED', 'CANCELLED', 'EXPIRED')),
  expires_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- The sweeper only ever looks at ACTIVE holds ordered by expiry.
CREATE INDEX IF NOT EXISTS holds_active_expiry ON holds (expires_at) WHERE status = 'ACTIVE';
CREATE INDEX IF NOT EXISTS holds_event ON holds (event_id) WHERE status = 'ACTIVE';
CREATE INDEX IF NOT EXISTS holds_user ON holds (user_id, created_at DESC);

CREATE TABLE IF NOT EXISTS bookings (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  -- One hold can become at most one booking.
  hold_id         UUID NOT NULL UNIQUE REFERENCES holds(id),
  event_id        BIGINT NOT NULL REFERENCES events(id),
  user_id         BIGINT NOT NULL REFERENCES users(id),
  seats           INT NOT NULL CHECK (seats > 0),
  status          TEXT NOT NULL DEFAULT 'CONFIRMED' CHECK (status IN ('CONFIRMED', 'CANCELLED')),
  idempotency_key TEXT NOT NULL,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  cancelled_at    TIMESTAMPTZ,
  -- G3: the same user + key can only ever produce one booking.
  CONSTRAINT bookings_user_key_unique UNIQUE (user_id, idempotency_key)
);

CREATE INDEX IF NOT EXISTS bookings_event ON bookings (event_id) WHERE status = 'CONFIRMED';
CREATE INDEX IF NOT EXISTS bookings_user ON bookings (user_id, created_at DESC);

-- G5: recompute the books from the raw rows, independently of the counter.
-- One statement = one snapshot, so the numbers are consistent with each other.
CREATE OR REPLACE VIEW event_ledger AS
SELECT
  e.id,
  e.capacity,
  e.available,
  COALESCE((SELECT SUM(h.seats) FROM holds h
            WHERE h.event_id = e.id AND h.status = 'ACTIVE'), 0)::int    AS held,
  COALESCE((SELECT SUM(b.seats) FROM bookings b
            WHERE b.event_id = e.id AND b.status = 'CONFIRMED'), 0)::int AS booked
FROM events e;
