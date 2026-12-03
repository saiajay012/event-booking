# Event Booking API

A backend for booking seats at events. Users can hold seats, confirm bookings, and cancel. Organisers can create events.

## Stack

- Node.js + Express
- PostgreSQL (Neon)
- JWT auth

## Setup

```bash
git clone https://github.com/saiajay012/event-booking.git
cd event-booking
npm install
cp .env.example .env
# fill in DATABASE_URL and JWT_SECRET in .env
npm run dev
```

Runs on http://localhost:3000

## Project structure

```
src/
  server.js       — starts the server
  app.js          — Express setup and routes
  db.js           — database connection
  schema.sql      — database tables
  auth.js         — login, signup, JWT
  errors.js       — error handling
  inventory.js    — seat hold and booking logic
  routes/
    auth.js       — /api/auth endpoints
    events.js     — /api/events endpoints
    me.js         — /api/me endpoints
    format.js     — response formatting
public/
  index.html      — frontend
  app.js          — frontend JS
  style.css       — styles
```

## API endpoints

| Method | Path | Description |
|--------|------|-------------|
| POST | /api/auth/signup | Register |
| POST | /api/auth/login | Login |
| GET | /api/events | List events |
| POST | /api/events | Create event (organiser) |
| GET | /api/events/:id | Event details |
| POST | /api/events/:id/holds | Hold seats |
| POST | /api/holds/:id/confirm | Confirm a hold |
| POST | /api/holds/:id/cancel | Cancel a hold |
| GET | /api/me/bookings | My bookings |
