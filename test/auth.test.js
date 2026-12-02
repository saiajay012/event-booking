const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { start, stop, api } = require("./helpers");

before(start);
after(stop);

test("sign up, log in, and read /me", async () => {
  const body = { name: "Asha", email: "Asha@Example.com", password: "password123", role: "organiser" };
  const s = await api("POST", "/api/auth/signup", { body });
  assert.equal(s.status, 201);
  assert.equal(s.body.user.email, "asha@example.com");
  assert.equal(s.body.user.role, "organiser");
  assert.equal(s.body.user.password_hash, undefined);

  const dup = await api("POST", "/api/auth/signup", { body });
  assert.equal(dup.status, 409);

  const bad = await api("POST", "/api/auth/login", { body: { email: "asha@example.com", password: "nope-nope" } });
  assert.equal(bad.status, 401);

  const ok = await api("POST", "/api/auth/login", { body: { email: "asha@example.com", password: "password123" } });
  assert.equal(ok.status, 200);
  const me = await api("GET", "/api/auth/me", { token: ok.body.token });
  assert.equal(me.body.user.name, "Asha");
});

test("signup validation", async () => {
  assert.equal((await api("POST", "/api/auth/signup", { body: { name: "", email: "a@b.co", password: "password123" } })).status, 400);
  assert.equal((await api("POST", "/api/auth/signup", { body: { name: "A", email: "nope", password: "password123" } })).status, 400);
  assert.equal((await api("POST", "/api/auth/signup", { body: { name: "A", email: "a@b.co", password: "short" } })).status, 400);
  // Anything other than "organiser" becomes a normal user.
  const r = await api("POST", "/api/auth/signup", { body: { name: "A", email: "a@b.co", password: "password123", role: "admin" } });
  assert.equal(r.body.user.role, "user");
});
