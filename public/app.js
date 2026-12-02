// Small single-page client. All rules (capacity, TTL, ownership) are enforced by the server;
// the UI only displays what the API returns.
const $ = (sel) => document.querySelector(sel);
const view = () => $("#view");
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

// ---------- session ----------
const store = {
  get(k) { try { return JSON.parse(localStorage.getItem(k)); } catch { return null; } },
  set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch {} },
  del(k) { try { localStorage.removeItem(k); } catch {} },
};
let session = store.get("session"); // { token, user }

// ---------- API ----------
async function api(method, path, body, headers = {}) {
  const res = await fetch(path, {
    method,
    headers: {
      "content-type": "application/json",
      ...(session ? { authorization: "Bearer " + session.token } : {}),
      ...headers,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  if (res.status === 401 && session) { logout(); throw new Error("Session expired. Please log in again."); }
  if (!res.ok) {
    const err = new Error(data.error?.message || "Request failed (" + res.status + ")");
    err.status = res.status; err.code = data.error?.code;
    throw err;
  }
  return data;
}

let toastTimer;
function toast(msg, isErr = false) {
  const t = $("#toast");
  t.textContent = msg; t.className = isErr ? "err" : ""; t.style.display = "block";
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (t.style.display = "none"), 3200);
}

// ---------- countdowns ----------
// Server sends expiresAt + serverTime; we store the clock offset so a wrong local clock
// doesn't break the countdown.
let clockOffset = 0;
function noteServerTime(serverTime) {
  if (serverTime) clockOffset = new Date(serverTime).getTime() - Date.now();
}
function secondsLeft(expiresAt) {
  return Math.max(0, Math.floor((new Date(expiresAt).getTime() - (Date.now() + clockOffset)) / 1000));
}
const fmt = (s) => Math.floor(s / 60) + ":" + String(s % 60).padStart(2, "0");

let tickTimer, pollTimer;
function clearTimers() { clearInterval(tickTimer); clearInterval(pollTimer); }
function startTicking(onExpire) {
  clearInterval(tickTimer);
  tickTimer = setInterval(() => {
    let expired = false;
    document.querySelectorAll("[data-expires]").forEach((el) => {
      const s = secondsLeft(el.dataset.expires);
      el.textContent = fmt(s);
      el.classList.toggle("low", s <= 20);
      if (s === 0 && !el.dataset.done) { el.dataset.done = "1"; expired = true; }
    });
    if (expired && onExpire) onExpire();
  }, 500);
}

// ---------- router ----------
const routes = [
  [/^#\/login$/, authView],
  [/^#\/events$/, eventsView],
  [/^#\/events\/new$/, newEventView],
  [/^#\/events\/(\d+)$/, eventView],
  [/^#\/mine$/, mineView],
];

function render() {
  clearTimers();
  if (!session && location.hash !== "#/login") { location.hash = "#/login"; return; }
  if (session && (location.hash === "" || location.hash === "#/login")) { location.hash = "#/events"; return; }
  renderNav();
  for (const [re, fn] of routes) {
    const m = location.hash.match(re);
    if (m) return fn(...m.slice(1)).catch((e) => toast(e.message, true));
  }
  location.hash = "#/events";
}
window.addEventListener("hashchange", render);

function renderNav() {
  const nav = $("#nav");
  if (!session) { nav.innerHTML = ""; return; }
  const link = (h, t) => `<a href="${h}" class="${location.hash === h ? "active" : ""}">${t}</a>`;
  nav.innerHTML =
    link("#/events", "Events") +
    (session.user.role === "organiser" ? link("#/events/new", "Create event") : "") +
    link("#/mine", "My bookings") +
    `<span class="who">${esc(session.user.name)} · ${esc(session.user.role)}</span>` +
    `<button id="logout">Log out</button>`;
  $("#logout").onclick = logout;
}

function logout() {
  session = null; store.del("session");
  location.hash = "#/login"; render();
}

// ---------- views ----------
async function authView() {
  let mode = "login";
  const draw = () => {
    view().innerHTML = `
    <div class="auth panel">
      <div class="tabs">
        <button data-m="login" class="${mode === "login" ? "on" : ""}">Log in</button>
        <button data-m="signup" class="${mode === "signup" ? "on" : ""}">Sign up</button>
      </div>
      <form id="authForm">
        ${mode === "signup" ? `<label>Name</label><input name="name" required maxlength="80" autocomplete="name">` : ""}
        <label>Email</label><input name="email" type="email" required autocomplete="email">
        <label>Password</label><input name="password" type="password" required minlength="8" autocomplete="${mode === "signup" ? "new-password" : "current-password"}">
        ${mode === "signup" ? `<label class="check"><input type="checkbox" name="organiser"> I'm an organiser (I want to create events)</label>` : ""}
        <button class="btn" style="width:100%;margin-top:18px">${mode === "login" ? "Log in" : "Create account"}</button>
      </form>
    </div>`;
    view().querySelectorAll(".tabs button").forEach((b) => (b.onclick = () => { mode = b.dataset.m; draw(); }));
    $("#authForm").onsubmit = async (e) => {
      e.preventDefault();
      const f = new FormData(e.target);
      const btn = e.target.querySelector("button.btn"); btn.disabled = true;
      try {
        const body = { email: f.get("email"), password: f.get("password") };
        if (mode === "signup") Object.assign(body, { name: f.get("name"), role: f.get("organiser") ? "organiser" : "user" });
        session = await api("POST", "/api/auth/" + mode, body);
        store.set("session", session);
        location.hash = "#/events";
      } catch (err) { toast(err.message, true); btn.disabled = false; }
    };
  };
  draw();
}

function availabilityBar(e) {
  const pct = (n) => (100 * n / e.capacity).toFixed(2) + "%";
  return `<div class="bar" title="booked ${e.booked} · held ${e.held} · free ${e.available}">
    <i class="b" style="width:${pct(e.booked)}"></i><i class="h" style="width:${pct(e.held)}"></i></div>`;
}

async function eventsView() {
  const draw = async () => {
    const { events } = await api("GET", "/api/events");
    view().innerHTML = `
      <div class="row"><div><h1>Events</h1><p class="muted">Availability refreshes every 5 seconds.</p></div>
      ${session.user.role === "organiser" ? `<a class="btn" href="#/events/new" style="text-decoration:none">+ Create event</a>` : ""}</div>
      ${events.length ? `<div class="grid">${events.map((e) => `
        <a class="card" href="#/events/${e.id}">
          <div class="row"><h3>${esc(e.name)}</h3>${e.available === 0 ? `<span class="pill sold">Full</span>` : ""}</div>
          <div class="muted">${esc(e.venue || "")}${e.startsAt ? " · " + new Date(e.startsAt).toLocaleString() : ""}</div>
          ${availabilityBar(e)}
          <div class="muted"><b style="color:var(--green)">${e.available}</b> of ${e.capacity} seats available</div>
        </a>`).join("")}</div>`
        : `<div class="panel empty">No events yet.${session.user.role === "organiser" ? " Create the first one." : ""}</div>`}`;
  };
  await draw();
  pollTimer = setInterval(() => draw().catch(() => {}), 5000);
}

async function newEventView() {
  if (session.user.role !== "organiser") { view().innerHTML = `<div class="panel empty">Only organisers can create events.</div>`; return; }
  view().innerHTML = `
    <h1>Create an event</h1>
    <form class="panel" id="evForm" style="max-width:520px">
      <label>Name</label><input name="name" required maxlength="120" placeholder="Kadapa → Hyderabad, Night Sleeper">
      <label>Venue / route</label><input name="venue" maxlength="120" placeholder="Kadapa RTC Complex">
      <label>Starts at</label><input name="startsAt" type="datetime-local">
      <label>Capacity (seats)</label><input name="capacity" type="number" min="1" max="100000" required value="36">
      <button class="btn" style="margin-top:18px">Create event</button>
    </form>`;
  $("#evForm").onsubmit = async (e) => {
    e.preventDefault();
    const f = new FormData(e.target);
    try {
      const { event } = await api("POST", "/api/events", {
        name: f.get("name"), venue: f.get("venue"),
        startsAt: f.get("startsAt") ? new Date(f.get("startsAt")).toISOString() : null,
        capacity: Number(f.get("capacity")),
      });
      toast("Event created.");
      location.hash = "#/events/" + event.id;
    } catch (err) { toast(err.message, true); }
  };
}

async function eventView(id) {
  const draw = async () => {
    const [{ event: e }, mine] = await Promise.all([api("GET", "/api/events/" + id), api("GET", "/api/me/bookings")]);
    const myHolds = mine.holds.filter((h) => h.eventId === id && h.status === "ACTIVE");
    if (myHolds[0]) noteServerTime(myHolds[0].serverTime);
    const myBookings = mine.bookings.filter((b) => b.eventId === id && b.status === "CONFIRMED");
    const focused = document.activeElement?.id === "seatCount" ? $("#seatCount").value : null;

    view().innerHTML = `
      <a href="#/events" class="muted">← All events</a>
      <div class="panel">
        <div class="row"><div><h1>${esc(e.name)}</h1>
          <p class="muted">${esc(e.venue || "")}${e.startsAt ? " · " + new Date(e.startsAt).toLocaleString() : ""} · by ${esc(e.organiser.name)}</p></div>
          ${e.available === 0 ? `<span class="pill sold">Full</span>` : ""}</div>
        ${availabilityBar(e)}
        <div class="stats">
          <div class="stat"><b>${e.capacity}</b><span>Capacity</span></div>
          <div class="stat"><b>${e.booked}</b><span>Booked</span></div>
          <div class="stat"><b>${e.held}</b><span>On hold</span></div>
          <div class="stat av"><b>${e.available}</b><span>Available</span></div>
        </div>
      </div>

      <div class="panel">
        <h2>Hold seats</h2>
        <p class="muted">A hold keeps seats for you for a short time. Confirm it before the timer runs out, or the seats go back to everyone.</p>
        <form id="holdForm" class="inline" style="margin-top:6px">
          <div><label>Seats</label><input id="seatCount" type="number" min="1" max="10" value="${focused || 1}" required></div>
          <button class="btn" ${e.available === 0 ? "disabled" : ""}>${e.available === 0 ? "Sold out" : "Hold seats"}</button>
        </form>
      </div>

      <div class="panel">
        <h2>Your holds &amp; bookings here</h2>
        ${myHolds.length + myBookings.length === 0 ? `<p class="muted">Nothing yet.</p>` : ""}
        ${myHolds.map(holdRow).join("")}
        ${myBookings.map(bookingRow).join("")}
      </div>`;

    if (focused) $("#seatCount").focus();
    $("#holdForm").onsubmit = async (ev) => {
      ev.preventDefault();
      const btn = ev.target.querySelector("button"); btn.disabled = true;
      try {
        const { hold } = await api("POST", `/api/events/${id}/holds`, { seats: Number($("#seatCount").value) });
        noteServerTime(hold.serverTime);
        toast(`Holding ${hold.seats} seat(s). Confirm before the timer ends.`);
      } catch (err) { toast(err.message, true); }
      await draw();
    };
    wireActions(draw);
  };
  await draw();
  startTicking(() => draw().catch(() => {}));
  pollTimer = setInterval(() => { if (document.activeElement?.id !== "seatCount") draw().catch(() => {}); }, 5000);
}

function holdRow(h) {
  const active = h.status === "ACTIVE" && secondsLeft(h.expiresAt) > 0;
  // A lapsed hold the sweeper hasn't reached yet is already expired as far as the user is concerned.
  const status = h.status === "ACTIVE" && !active ? "EXPIRED" : h.status;
  return `<div class="item">
    <div><span class="pill ${status}">HOLD · ${status}</span>
      <div style="margin-top:6px"><b>${h.seats} seat(s)</b>${h.eventName ? ` · <a href="#/events/${esc(h.eventId)}">${esc(h.eventName)}</a>` : ""}</div>
      <div class="muted">Hold ${esc(h.id.slice(0, 8))}</div></div>
    ${active ? `<div class="row">
      <span class="muted">expires in <span class="timer" data-expires="${esc(h.expiresAt)}">${fmt(secondsLeft(h.expiresAt))}</span></span>
      <button class="btn small" data-confirm="${esc(h.id)}">Confirm</button>
      <button class="btn small danger" data-cancel-hold="${esc(h.id)}">Release</button></div>` : ""}
  </div>`;
}

function bookingRow(b) {
  return `<div class="item">
    <div><span class="pill ${b.status}">BOOKING · ${b.status}</span>
      <div style="margin-top:6px"><b>${b.seats} seat(s)</b>${b.eventName ? ` · <a href="#/events/${esc(b.eventId)}">${esc(b.eventName)}</a>` : ""}</div>
      <div class="muted">Booking ${esc(b.id.slice(0, 8))} · ${new Date(b.createdAt).toLocaleString()}</div></div>
    ${b.status === "CONFIRMED" ? `<button class="btn small danger" data-cancel-booking="${esc(b.id)}">Cancel booking</button>` : ""}
  </div>`;
}

// One idempotency key per hold, kept in localStorage, so a retry (double-click,
// flaky network, page reload) sends the SAME key and the server returns the same booking.
function idemKeyFor(holdId) {
  const k = "idem:" + holdId;
  let key = store.get(k);
  if (!key) { key = crypto.randomUUID ? crypto.randomUUID() : holdId + "-" + Date.now(); store.set(k, key); }
  return key;
}

async function confirmWithRetry(holdId) {
  const key = idemKeyFor(holdId);
  for (let attempt = 1; ; attempt++) {
    try {
      return await api("POST", `/api/holds/${holdId}/confirm`, undefined, { "Idempotency-Key": key });
    } catch (err) {
      // Only retry when we never got an answer (network error); same key every time.
      if (err.status || attempt >= 3) throw err;
      await new Promise((r) => setTimeout(r, 400 * attempt));
    }
  }
}

function wireActions(redraw) {
  document.querySelectorAll("[data-confirm]").forEach((b) => (b.onclick = async () => {
    b.disabled = true;
    try {
      const { booking, replayed } = await confirmWithRetry(b.dataset.confirm);
      toast(replayed ? "Already confirmed - showing your existing booking." : `Booked! ${booking.seats} seat(s) confirmed.`);
    } catch (err) { toast(err.message, true); }
    await redraw();
  }));
  document.querySelectorAll("[data-cancel-hold]").forEach((b) => (b.onclick = async () => {
    b.disabled = true;
    try { await api("POST", `/api/holds/${b.dataset.cancelHold}/cancel`); toast("Hold released."); }
    catch (err) { toast(err.message, true); }
    await redraw();
  }));
  document.querySelectorAll("[data-cancel-booking]").forEach((b) => (b.onclick = async () => {
    if (!confirm("Cancel this booking? The seats go back on sale.")) return;
    b.disabled = true;
    try { await api("POST", `/api/bookings/${b.dataset.cancelBooking}/cancel`); toast("Booking cancelled."); }
    catch (err) { toast(err.message, true); }
    await redraw();
  }));
}

async function mineView() {
  const draw = async () => {
    const { holds, bookings } = await api("GET", "/api/me/bookings");
    if (holds[0]) noteServerTime(holds[0].serverTime);
    view().innerHTML = `
      <h1>My bookings</h1>
      <div class="panel"><h2>Bookings</h2>
        ${bookings.length ? bookings.map(bookingRow).join("") : `<p class="muted">No bookings yet.</p>`}
      </div>
      <div class="panel"><h2>Holds</h2>
        ${holds.length ? holds.map(holdRow).join("") : `<p class="muted">No holds yet.</p>`}
      </div>`;
    wireActions(draw);
  };
  await draw();
  startTicking(() => draw().catch(() => {}));
}

render();
