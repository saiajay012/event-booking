const express = require("express");
const bcrypt = require("bcryptjs");
const { pool } = require("../db");
const { signToken, requireAuth } = require("../auth");
const { AppError, badRequest, unauthorized } = require("../errors");

const router = express.Router();
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

const publicUser = (u) => ({ id: String(u.id), name: u.name, email: u.email, role: u.role });

router.post("/signup", async (req, res) => {
  const name = String(req.body?.name ?? "").trim();
  const email = String(req.body?.email ?? "").trim().toLowerCase();
  const password = String(req.body?.password ?? "");
  const role = req.body?.role === "organiser" ? "organiser" : "user";

  if (!name || name.length > 80) throw badRequest("Name is required (max 80 characters).");
  if (!EMAIL_RE.test(email) || email.length > 200) throw badRequest("Enter a valid email address.");
  if (password.length < 8 || password.length > 200) throw badRequest("Password must be at least 8 characters.");

  const hash = await bcrypt.hash(password, 10);
  try {
    const { rows } = await pool.query(
      `INSERT INTO users (name, email, password_hash, role) VALUES ($1, $2, $3, $4) RETURNING *`,
      [name, email, hash, role]
    );
    res.status(201).json({ token: signToken(rows[0]), user: publicUser(rows[0]) });
  } catch (err) {
    if (err.code === "23505") throw new AppError(409, "EMAIL_TAKEN", "An account with this email already exists.");
    throw err;
  }
});

router.post("/login", async (req, res) => {
  const email = String(req.body?.email ?? "").trim().toLowerCase();
  const password = String(req.body?.password ?? "");
  const { rows } = await pool.query("SELECT * FROM users WHERE email = $1", [email]);
  // Same message whether the email or the password is wrong.
  if (!rows[0] || !(await bcrypt.compare(password, rows[0].password_hash))) {
    throw unauthorized("Wrong email or password.");
  }
  res.json({ token: signToken(rows[0]), user: publicUser(rows[0]) });
});

router.get("/me", requireAuth, async (req, res) => {
  const { rows } = await pool.query("SELECT * FROM users WHERE id = $1", [req.user.id]);
  if (!rows[0]) throw unauthorized();
  res.json({ user: publicUser(rows[0]) });
});

module.exports = router;
