# Event Booking API

A backend for booking seats at events. Users can hold seats, confirm bookings, and cancel. Organisers can create events.

## Stack

| Part     | Technology                      |
|----------|---------------------------------|
| Backend  | Node.js 22, Express 5           |
| Database | PostgreSQL (hosted on Neon)     |
| Frontend | HTML, CSS, JavaScript           |
| Login    | JWT tokens, bcrypt password hashing |
| Hosting  | Render (free web service)       |

## Setup

```bash
git clone https://github.com/tharun9913/event-booking.git
cd event-booking
npm install
npm run dev
```

Runs on http://localhost:3000

## Project structure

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

## API endpoints

| Method | Path | Auth | Description |
|--------|------|------|-------------|
| POST | /api/auth/signup | — | Register |
| POST | /api/auth/login | — | Login |
| GET | /api/auth/me | ✓ | Current user |
| GET | /api/health | — | Health check |
| GET | /api/events | ✓ | List all trips |
| POST | /api/events | organiser | Create a trip |
| GET | /api/events/:id | ✓ | Trip detail + seat map |
| POST | /api/events/:id/holds | ✓ | Hold seats |
| POST | /api/holds/:id/confirm | ✓ | Confirm hold → booking |
| POST | /api/holds/:id/cancel | ✓ | Release a hold |
| POST | /api/bookings/:id/cancel | ✓ | Cancel a booking |
| GET | /api/me/bookings | ✓ | My holds + bookings |



## Neon PostgreSQL

This project uses [Neon](https://neon.tech) — serverless Postgres in the cloud. No local Postgres or Docker needed.

1. Create a free database at [neon.tech](https://neon.tech)
2. Copy the connection string into your `.env`:

```
DATABASE_URL=postgresql://user:pass@host.neon.tech/dbname?sslmode=require
```

The schema (`src/schema.sql`) runs automatically on every startup — no manual migrations needed.

## Render

Deploy on [Render](https://render.com) for free:

1. Push your code to GitHub
2. Create a new **Web Service** on Render, point it at your repo
3. Set the environment variables:
   ```
   DATABASE_URL=postgresql://...
   JWT_SECRET=your-secret
   NODE_ENV=production
   ```
4. Start command: `npm start`

Render will build and deploy automatically on every push.

## Live Demo




