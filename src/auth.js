const jwt = require("jsonwebtoken");
const { unauthorized, forbidden } = require("./errors");

const JWT_SECRET = process.env.JWT_SECRET || (() => {
  if (process.env.NODE_ENV === "production") {
    throw new Error("JWT_SECRET must be set in production.");
  }
  console.warn("[auth] JWT_SECRET not set - using an insecure development secret.");
  return "dev-only-insecure-secret";
})();

function signToken(user) {
  return jwt.sign({ sub: String(user.id), role: user.role, name: user.name }, JWT_SECRET, {
    expiresIn: "12h",
  });
}

/** The user id comes ONLY from the verified token, never from the request body (G4). */
function requireAuth(req, _res, next) {
  const header = req.get("authorization") || "";
  const token = header.startsWith("Bearer ") ? header.slice(7) : null;
  if (!token) return next(unauthorized());
  try {
    const p = jwt.verify(token, JWT_SECRET);
    req.user = { id: p.sub, role: p.role, name: p.name };
    next();
  } catch {
    next(unauthorized("Your session has expired. Please log in again."));
  }
}

function requireOrganiser(req, _res, next) {
  if (req.user?.role !== "organiser") return next(forbidden("Only organisers can create events."));
  next();
}

module.exports = { signToken, requireAuth, requireOrganiser };
