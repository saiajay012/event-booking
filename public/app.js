// Pvt Travels - bus seat booking client.
// All rules (seat limits, TTL, ownership) are enforced by the server; this page only shows
// what the API returns and sends what the user picks.
const $ = (sel) => document.querySelector(sel);
const view = () => $("#view");
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const money = (n) => (n == null ? "" : "₹" + Number(n).toLocaleString("en-IN"));
const CITIES = ["Kadapa", "Hyderabad", "Bangalore", "Chennai", "Vijayawada", "Tirupati", "Visakhapatnam", "Kurnool"];
const BUS_TYPES = ["AC Sleeper", "Non-AC Sleeper", "AC Seater", "Non-AC Seater"];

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
  toastTimer = setTimeout(() => (t.style.display = "none"), 3400);
}

// ---------- formatting ----------
const fmtTime = (d) => (d ? new Date(d).toLocaleTimeString("en-IN", { hour: "2-digit", minute: "2-digit" }) : "--:--");
const fmtDate = (d) => (d ? new Date(d).toLocaleDateString("en-IN", { weekday: "short", day: "numeric", month: "short" }) : "");
const isSleeper = (t) => /sleeper/i.test(t?.busType || t || "");
const route = (t) => (t.from && t.to ? `${esc(t.from)} → ${esc(t.to)}` : esc(t.name));
function seatLabel(no, capacity, sleeper) {
  if (!sleeper) return "S" + no;
  const half = Math.ceil(capacity / 2);
  return no <= half ? "L" + no : "U" + (no - half);
}
const seatList = (nums, cap, type) => (nums || []).map((n) => seatLabel(n, cap, isSleeper(type))).join(", ");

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
  [/^\/login$/, authView],
  [/^\/trips$/, tripsView],
  [/^\/trips\/new$/, newTripView],
  [/^\/trips\/(\d+)$/, tripView],
  [/^\/mine$/, mineView],
];

function navigate(path) {
  history.pushState(null, "", path);
  render();
}

function render() {
  clearTimers();
  const path = location.pathname;
  if (!session && path !== "/login") { history.replaceState(null, "", "/login"); render(); return; }
  if (session && (path === "/" || path === "/login")) { history.replaceState(null, "", "/trips"); render(); return; }
  renderNav();
  for (const [re, fn] of routes) {
    const m = path.match(re);
    if (m) return fn(...m.slice(1)).catch((e) => toast(e.message, true));
  }
  history.replaceState(null, "", "/trips");
  render();
}
window.addEventListener("popstate", render);

document.addEventListener("click", (e) => {
  const a = e.target.closest("a[href]");
  if (!a) return;
  const url = new URL(a.href, location.origin);
  if (url.origin !== location.origin || url.pathname.startsWith("/api")) return;
  e.preventDefault();
  navigate(url.pathname);
});

function renderNav() {
  const nav = $("#nav");
  if (!session) { nav.innerHTML = ""; return; }
  const link = (h, t) => `<a href="${h}" class="${location.pathname === h ? "active" : ""}">${t}</a>`;
  nav.innerHTML =
    link("/trips", "Search buses") +
    (session.user.role === "organiser" ? link("/trips/new", "Add a trip") : "") +
    link("/mine", "My bookings") +
    `<span class="who">${esc(session.user.name)} · ${esc(session.user.role)}</span>` +
    `<button id="logout">Log out</button>`;
  $("#logout").onclick = logout;
}

function logout() {
  session = null; store.del("session");
  navigate("/login");
}

// ---------- login / signup ----------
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
        ${mode === "signup" ? `<label class="check"><input type="checkbox" name="organiser"> I'm a bus operator (I want to add trips)</label>` : ""}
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
        navigate("/trips");
      } catch (err) { toast(err.message, true); btn.disabled = false; }
    };
  };
  draw();
}

// ---------- search buses ----------
const search = { from: "", to: "", date: "", type: "all" };

function busCard(t) {
  const sold = t.available === 0;
  const pct = Math.round(100 * (t.capacity - t.available) / t.capacity);
  const availClass = t.available <= 5 ? "scarce" : "";
  return `<div class="bus-card">
    <div class="bus-top">
      <div class="bus-info">
        <div class="bus-name">${esc(t.name)}</div>
        <div class="bus-meta"><span class="type-badge">${esc(t.busType || "Bus")}</span><span class="muted">${t.capacity} seats</span></div>
      </div>
      <div class="bus-route">
        <div class="route-city"><span class="city-time">${fmtTime(t.startsAt)}</span><span class="city-name">${esc(t.from || "")}</span></div>
        <div class="route-mid"><span class="route-line"></span><span class="route-arrow" aria-hidden="true">🚌</span><span class="route-line"></span></div>
        <div class="route-city right"><span class="city-name">${esc(t.to || "")}</span><span class="city-date">${fmtDate(t.startsAt)}</span></div>
      </div>
      <div class="fare">${money(t.fare)}${t.fare != null ? "<small>/seat</small>" : ""}</div>
    </div>
    <div class="bus-bottom">
      <div class="avail-wrap">
        <div class="bar"><i class="b" style="width:${(100 * t.booked / t.capacity).toFixed(1)}%"></i><i class="h" style="width:${(100 * t.held / t.capacity).toFixed(1)}%"></i></div>
        <div class="avail-row">
          <span class="${availClass}"><b style="color:${t.available <= 5 ? "var(--red)" : "var(--green)"}">${t.available}</b> seat${t.available === 1 ? "" : "s"} left${t.held ? ` · <span class="muted">${t.held} on hold</span>` : ""}</span>
          ${t.venue ? `<span class="muted boarding">📍 ${esc(t.venue)}</span>` : ""}
        </div>
      </div>
      <a class="btn ${sold ? "disabled" : ""}" href="/trips/${t.id}">${sold ? "Sold out" : "View trip →"}</a>
    </div>
  </div>`;
}

// Custom dropdown: a hidden input carries the value so FormData and "input" listeners keep working.
function dropdown(name, value, items, label) {
  const cur = items.find((i) => i.v === value) || items[0];
  return `<div class="dd">
    <input type="hidden" name="${name}" value="${esc(cur.v)}">
    <button type="button" class="dd-btn" aria-haspopup="listbox" aria-expanded="false" aria-label="${esc(label)}"><span class="dd-val">${esc(cur.l)}</span></button>
    <ul class="dd-menu" role="listbox" tabindex="-1" hidden>
      ${items.map((i) => `<li role="option" tabindex="-1" data-v="${esc(i.v)}" aria-selected="${i === cur}">${esc(i.l)}</li>`).join("")}
    </ul>
  </div>`;
}

function setDropdown(dd, v) {
  const opts = [...dd.querySelectorAll("[role=option]")];
  const opt = opts.find((o) => o.dataset.v === v) || opts[0];
  dd.querySelector("input").value = opt.dataset.v;
  dd.querySelector(".dd-val").textContent = opt.textContent;
  opts.forEach((o) => o.setAttribute("aria-selected", String(o === opt)));
}

function toggleDropdown(dd, open) {
  const btn = dd.querySelector(".dd-btn"), menu = dd.querySelector(".dd-menu");
  dd.classList.toggle("open", open);
  menu.hidden = !open;
  btn.setAttribute("aria-expanded", String(open));
  if (open) (menu.querySelector("[aria-selected=true]") || menu.firstElementChild).focus();
}

let ddOutsideWired = false;
function wireDropdowns(root) {
  if (!ddOutsideWired) {
    ddOutsideWired = true;
    document.addEventListener("click", (e) => {
      document.querySelectorAll(".dd.open").forEach((d) => { if (!d.contains(e.target)) toggleDropdown(d, false); });
    });
  }
  root.querySelectorAll(".dd").forEach((dd) => {
    const btn = dd.querySelector(".dd-btn"), menu = dd.querySelector(".dd-menu");
    const choose = (opt) => {
      setDropdown(dd, opt.dataset.v);
      toggleDropdown(dd, false);
      btn.focus();
      dd.querySelector("input").dispatchEvent(new Event("input", { bubbles: true }));
    };
    btn.onclick = () => {
      root.querySelectorAll(".dd.open").forEach((d) => { if (d !== dd) toggleDropdown(d, false); });
      toggleDropdown(dd, !dd.classList.contains("open"));
    };
    btn.onkeydown = (e) => {
      if (e.key === "ArrowDown" || e.key === "ArrowUp") { e.preventDefault(); toggleDropdown(dd, true); }
    };
    menu.onclick = (e) => { const o = e.target.closest("[role=option]"); if (o) choose(o); };
    menu.onkeydown = (e) => {
      const opts = [...menu.querySelectorAll("[role=option]")];
      const i = opts.indexOf(document.activeElement);
      const go = (n) => { e.preventDefault(); opts[(n + opts.length) % opts.length].focus(); };
      if (e.key === "ArrowDown") go(i + 1);
      else if (e.key === "ArrowUp") go(i - 1);
      else if (e.key === "Home") go(0);
      else if (e.key === "End") go(opts.length - 1);
      else if (e.key === "Enter" || e.key === " ") { e.preventDefault(); if (i >= 0) choose(opts[i]); }
      else if (e.key === "Escape") { e.preventDefault(); toggleDropdown(dd, false); btn.focus(); }
      else if (e.key === "Tab") toggleDropdown(dd, false);
    };
  });
}

async function tripsView() {
  const cityItems = [{ v: "", l: "Any" }, ...CITIES.map((c) => ({ v: c, l: c }))];
  const typeItems = [{ v: "all", l: "All types" }, ...BUS_TYPES.map((t) => ({ v: t, l: t }))];
  view().innerHTML = `
    <div class="trips-hero">
      <div class="trips-hero-text">
        <h1>Find your bus</h1>
        <p>Live seats · locked while you book · no surprises</p>
      </div>
      ${session.user.role === "organiser" ? `<a class="btn" href="/trips/new">+ Add a trip</a>` : ""}
    </div>
    <form class="searchbox" id="searchForm">
      <div class="sf"><span class="sf-icon">📍</span><div class="sf-field"><label>From</label>${dropdown("from", search.from, cityItems, "From city")}</div><button type="button" class="sf-swap" id="swapBtn" title="Swap cities">⇄</button></div>
      <div class="sf"><span class="sf-icon">🏁</span><div class="sf-field"><label>To</label>${dropdown("to", search.to, cityItems, "To city")}</div></div>
      <div class="sf"><span class="sf-icon">📅</span><div class="sf-field"><label>Date</label><input type="date" name="date" value="${search.date}" min="${new Date().toLocaleDateString("en-CA")}"></div></div>
      <div class="sf"><span class="sf-icon">🚌</span><div class="sf-field"><label>Bus type</label>${dropdown("type", search.type, typeItems, "Bus type")}</div></div>
      <button type="submit" class="sf-search-btn"><svg width="16" height="16" fill="none" stroke="currentColor" stroke-width="2.2" viewBox="0 0 24 24"><circle cx="11" cy="11" r="7"/><line x1="17" y1="17" x2="22" y2="22"/></svg>Search</button>
    </form>
    <div class="results-header">
      <span id="count" class="muted">Loading…</span>
      <span class="live-dot" title="Auto-refreshes every 5 s">● Live</span>
    </div>
    <div id="results"></div>`;

  const form = $("#searchForm");
  const syncSearch = () => {
    const f = new FormData(form);
    Object.assign(search, { from: f.get("from"), to: f.get("to"), date: f.get("date"), type: f.get("type") });
    drawResults();
  };
  form.oninput = syncSearch;
  form.onsubmit = (e) => { e.preventDefault(); syncSearch(); };
  wireDropdowns(form);
  const dateInput = form.date;
  dateInput.closest(".sf").addEventListener("click", () => { try { dateInput.showPicker(); } catch {} });
  $("#swapBtn").onclick = () => {
    const [from, to] = [form.from.value, form.to.value];
    setDropdown(form.from.closest(".dd"), to);
    setDropdown(form.to.closest(".dd"), from);
    syncSearch();
  };

  let trips = [];
  const drawResults = () => {
    const list = trips.filter((t) =>
      (!search.from || t.from === search.from) && (!search.to || t.to === search.to) &&
      (search.type === "all" || t.busType === search.type) &&
      (!search.date || (t.startsAt && new Date(t.startsAt).toLocaleDateString("en-CA") === search.date)));
    $("#count").textContent = `${list.length} bus${list.length === 1 ? "" : "es"} found`;
    $("#results").innerHTML = list.length ? list.map(busCard).join("")
      : `<div class="panel empty"><div style="font-size:48px;margin-bottom:4px">🛣️</div><h3>No buses on this route</h3><p class="muted">Try a different date, city or bus type.${session.user.role === "organiser" ? `<br><a href="/trips/new">Add a trip →</a>` : ""}</p></div>`;
  };
  const load = async () => { trips = (await api("GET", "/api/events")).events; drawResults(); };
  await load();
  pollTimer = setInterval(() => load().catch(() => {}), 5000);
}

// ---------- add a trip (operator) ----------
async function newTripView() {
  if (session.user.role !== "organiser") { view().innerHTML = `<div class="panel empty">Only bus operators can add trips.</div>`; return; }
  const cityList = `<datalist id="cities">${CITIES.map((c) => `<option value="${c}">`).join("")}</datalist>`;
  view().innerHTML = `
    <div class="page-header">
      <div><a href="/trips" class="back-link">← Back to buses</a><h1>Add a bus trip</h1></div>
    </div>
    <form class="panel form-grid" id="tripForm">
      ${cityList}
      <div class="span2"><label>Operator / bus name</label><input name="name" required maxlength="120" placeholder="e.g. Orange Private Travels"></div>
      <div><label>From</label><input name="from" list="cities" required maxlength="60" placeholder="Kadapa"></div>
      <div><label>To</label><input name="to" list="cities" required maxlength="60" placeholder="Hyderabad"></div>
      <div><label>Departure</label><input name="startsAt" type="datetime-local" required placeholder="yyyy-mm-dd --:--" class="dt-input"></div>
      <div><label>Boarding point</label><input name="venue" maxlength="120" placeholder="e.g. Kadapa RTC Complex"></div>
      <div><label>Bus type</label><select name="busType">${BUS_TYPES.map((t) => `<option>${t}</option>`).join("")}</select></div>
      <div><label>Total seats</label><input name="capacity" type="number" min="1" max="60" required value="24"></div>
      <div><label>Fare per seat (₹)</label><input name="fare" type="number" min="0" max="100000" required value="1200"></div>
      <div class="span2"><button class="btn" style="min-width:140px">Add trip</button></div>
    </form>`;
  const form = $("#tripForm");
  form.busType.onchange = () => { form.capacity.value = isSleeper(form.busType.value) ? 24 : 36; };
  form.onsubmit = async (e) => {
    e.preventDefault();
    const f = new FormData(form);
    try {
      const { event } = await api("POST", "/api/events", {
        name: f.get("name"), from: f.get("from"), to: f.get("to"), venue: f.get("venue"),
        startsAt: new Date(f.get("startsAt")).toISOString(), busType: f.get("busType"),
        capacity: Number(f.get("capacity")), fare: Number(f.get("fare")),
      });
      toast("Trip added.");
      navigate("/trips/" + event.id);
    } catch (err) { toast(err.message, true); }
  };
}

// ---------- one trip: seat map ----------
function seatMap(trip, seats, selected) {
  const sleeper = isSleeper(trip.busType);
  const half = Math.ceil(trip.capacity / 2);
  const decks = sleeper
    ? [["Lower deck", seats.filter((s) => s.no <= half)], ["Upper deck", seats.filter((s) => s.no > half)]]
    : [["", seats]];
  const seatBtn = (s) => {
    const sel = selected.has(s.no);
    const cls = s.state === "free" ? (sel ? "selected" : "") : s.mine ? (s.state === "booked" ? "mine-booked" : "mine-held") : s.state;
    const title = s.state === "free" ? "Available" : s.mine ? (s.state === "booked" ? "Your booked seat" : "Your held seat") : s.state === "booked" ? "Booked" : "On hold";
    return `<button class="seat ${sleeper ? "sleeper" : ""} ${cls}" data-seat="${s.no}" ${s.state !== "free" ? "disabled" : ""}
      title="${seatLabel(s.no, trip.capacity, sleeper)} · ${title}" aria-pressed="${sel}">${seatLabel(s.no, trip.capacity, sleeper)}</button>`;
  };
  const rows = (list) => {
    let html = "";
    for (let i = 0; i < list.length; i += 4) {
      const r = list.slice(i, i + 4);
      html += `<div class="seat-row">${seatBtn(r[0])}${r[1] ? seatBtn(r[1]) : "<span></span>"}<span></span>${r[2] ? seatBtn(r[2]) : "<span></span>"}${r[3] ? seatBtn(r[3]) : "<span></span>"}</div>`;
    }
    return html;
  };
  return decks.map(([name, list]) => `
    <div class="seat-layout">
      <div class="bus-front">${name ? esc(name) + " · FRONT" : "FRONT / DRIVER"}</div>
      ${rows(list)}
      <div class="bus-rear">REAR</div>
    </div>`).join("");
}

async function tripView(id) {
  const selected = new Set();
  let busy = false;

  const draw = async () => {
    const [{ event: t, seats }, mine] = await Promise.all([api("GET", "/api/events/" + id), api("GET", "/api/me/bookings")]);
    const myHolds = mine.holds.filter((h) => h.eventId === id && h.status === "ACTIVE");
    if (myHolds[0]) noteServerTime(myHolds[0].serverTime);
    const myBookings = mine.bookings.filter((b) => b.eventId === id && b.status === "CONFIRMED");
    // Drop selections that someone else took since the last refresh.
    for (const n of [...selected]) if (seats[n - 1]?.state !== "free") selected.delete(n);
    const pick = [...selected].sort((a, b) => a - b);

    view().innerHTML = `
      <a href="/trips" class="back-link">← Back to buses</a>
      <div class="trip-head">
        <div class="trip-head-left">
          <h1>${route(t)}</h1>
          <p class="muted">${esc(t.name)} · ${esc(t.busType || "")} · ${fmtDate(t.startsAt)} ${fmtTime(t.startsAt)}${t.venue ? " · Boarding: " + esc(t.venue) : ""}</p>
        </div>
        <div class="trip-head-right">
          <div class="fare">${money(t.fare)}<small>/seat</small></div>
          <div class="trip-avail">● ${t.available} available</div>
        </div>
      </div>

      <div class="trip-grid">
        <div class="panel">
          <h2>Choose your seats</h2>
          <div class="seat-legend">
            <span><i class="lg free"></i>Available</span><span><i class="lg selected"></i>Selected</span>
            <span><i class="lg held"></i>On hold</span><span><i class="lg booked"></i>Booked</span>
            <span><i class="lg mine-held"></i>Yours</span>
          </div>
          <div class="decks">${seatMap(t, seats, selected)}</div>
        </div>

        <div class="side">
          <div class="panel selection-panel">
            <h2>Your selection</h2>
            <p style="min-height:20px">${pick.length ? `<b style="font-size:15px">${seatList(pick, t.capacity, t.busType)}</b>` : `<span class="muted">Tap free seats on the map.</span>`}</p>
            <div class="total-row"><span class="muted">${pick.length} seat${pick.length === 1 ? "" : "s"} · Total</span><span class="total">${money((t.fare || 0) * pick.length)}</span></div>
            <button class="btn" id="holdBtn" style="width:100%" ${pick.length ? "" : "disabled"}>Hold ${pick.length || ""} seat${pick.length === 1 ? "" : "s"}</button>
            <p class="muted" style="margin-top:10px;font-size:12px">Held seats are yours for 2 minutes. Confirm before the timer ends.</p>
          </div>
          <div class="panel">
            <h2>Your holds &amp; tickets</h2>
            ${myHolds.length + myBookings.length === 0 ? `<p class="muted">Nothing on this bus yet.</p>` : ""}
            ${myHolds.map((h) => holdRow(h, t)).join("")}
            ${myBookings.map((b) => bookingRow(b, t)).join("")}
          </div>
        </div>
      </div>`;

    view().querySelectorAll(".seat[data-seat]:not(:disabled)").forEach((b) => (b.onclick = () => {
      const n = Number(b.dataset.seat);
      if (selected.has(n)) selected.delete(n);
      else selected.add(n);
      draw().catch((e) => toast(e.message, true));
    }));
    $("#holdBtn").onclick = async () => {
      busy = true; $("#holdBtn").disabled = true;
      try {
        const { hold } = await api("POST", `/api/events/${id}/holds`, { seats: pick });
        noteServerTime(hold.serverTime);
        selected.clear();
        toast(`Seats ${seatList(hold.seatNumbers, t.capacity, t.busType)} held. Confirm before the timer ends.`);
      } catch (err) {
        toast(err.message, true);
        if (err.code === "SEAT_TAKEN") selected.clear();
      }
      busy = false;
      await draw();
    };
    wireActions(draw);
  };
  await draw();
  startTicking(() => draw().catch(() => {}));
  pollTimer = setInterval(() => { if (!busy) draw().catch(() => {}); }, 4000);
}

function holdRow(h, t = h.trip) {
  const active = h.status === "ACTIVE" && secondsLeft(h.expiresAt) > 0;
  // A lapsed hold the sweeper hasn't reached yet is already expired as far as the user is concerned.
  const status = h.status === "ACTIVE" && !active ? "EXPIRED" : h.status;
  const cap = t?.capacity ?? h.trip?.capacity ?? 0;
  return `<div class="item">
    <div><span class="pill ${status}">HOLD · ${status}</span>
      <div style="margin-top:6px"><b>${h.seats} seat(s)</b>${h.seatNumbers?.length && cap ? ` · ${seatList(h.seatNumbers, cap, t.busType)}` : h.seatNumbers?.length ? ` · seats ${h.seatNumbers.join(", ")}` : ""}</div>
      ${h.trip ? `<div class="muted"><a href="/trips/${esc(h.eventId)}">${route(h.trip)}</a> · ${fmtDate(h.trip.departsAt)} ${fmtTime(h.trip.departsAt)}</div>` : ""}</div>
    ${active ? `<div class="row">
      <span class="muted">expires in <span class="timer" data-expires="${esc(h.expiresAt)}">${fmt(secondsLeft(h.expiresAt))}</span></span>
      <button class="btn small" data-confirm="${esc(h.id)}">Confirm</button>
      <button class="btn small danger" data-cancel-hold="${esc(h.id)}">Release</button></div>` : ""}
  </div>`;
}

function bookingRow(b, t) {
  const cap = t?.capacity;
  return `<div class="item">
    <div><span class="pill ${b.status}">TICKET · ${b.status}</span>
      <div style="margin-top:6px"><b>${b.seats} seat(s)</b>${b.seatNumbers?.length ? " · " + (cap ? seatList(b.seatNumbers, cap, t.busType) : "seats " + b.seatNumbers.join(", ")) : ""}</div>
      <div class="muted">PNR ${esc(b.id.slice(0, 8).toUpperCase())}</div></div>
    ${b.status === "CONFIRMED" ? `<button class="btn small danger" data-cancel-booking="${esc(b.id)}">Cancel ticket</button>` : ""}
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
      toast(replayed ? "Already confirmed - showing your existing ticket." : `Booked! ${booking.seats} seat(s) confirmed.`);
    } catch (err) { toast(err.message, true); }
    await redraw();
  }));
  document.querySelectorAll("[data-cancel-hold]").forEach((b) => (b.onclick = async () => {
    b.disabled = true;
    try { await api("POST", `/api/holds/${b.dataset.cancelHold}/cancel`); toast("Seats released."); }
    catch (err) { toast(err.message, true); }
    await redraw();
  }));
  document.querySelectorAll("[data-cancel-booking]").forEach((b) => (b.onclick = async () => {
    if (!confirm("Cancel this ticket? The seats go back on sale.")) return;
    b.disabled = true;
    try { await api("POST", `/api/bookings/${b.dataset.cancelBooking}/cancel`); toast("Ticket cancelled."); }
    catch (err) { toast(err.message, true); }
    await redraw();
  }));
}

// ---------- my bookings: tickets ----------
function ticket(b) {
  const t = b.trip || {};
  const seatsTxt = t.capacity ? seatList(b.seatNumbers, t.capacity, t.busType) : (b.seatNumbers || []).join(", ");
  return `<div class="ticket ${b.status}">
    <div class="ticket-head">
      <div><div class="brand-sm">PVT TRAVELS</div><div class="muted">E-ticket · ${esc(t.name || "")}</div></div>
      <div style="text-align:right"><div class="ticket-code">PNR ${esc(b.id.slice(0, 8).toUpperCase())}</div><span class="pill ${b.status}">${b.status}</span></div>
    </div>
    <div class="ticket-route">
      <div><h2>${esc(t.from || "-")}</h2><span class="muted">${fmtTime(t.departsAt)}</span></div>
      <div class="arrow">🚌 →</div>
      <div><h2>${esc(t.to || "-")}</h2><span class="muted">${fmtDate(t.departsAt)}</span></div>
    </div>
    <div class="ticket-details">
      <div><small>BUS TYPE</small><b>${esc(t.busType || "-")}</b></div>
      <div><small>SEATS</small><b>${seatsTxt || b.seats}</b></div>
      <div><small>FARE</small><b>${money((t.fare || 0) * b.seats)}</b></div>
      <div><small>BOARDING</small><b>${esc(t.boardingPoint || "-")}</b></div>
      <div><small>BOOKED</small><b>${new Date(b.createdAt).toLocaleString("en-IN")}</b></div>
      <div style="text-align:right">${b.status === "CONFIRMED" ? `<button class="btn small danger" data-cancel-booking="${esc(b.id)}">Cancel ticket</button>` : ""}</div>
    </div>
  </div>`;
}

async function mineView() {
  const draw = async () => {
    const { holds, bookings } = await api("GET", "/api/me/bookings");
    if (holds[0]) noteServerTime(holds[0].serverTime);
    const active = holds.filter((h) => h.status === "ACTIVE");
    const past = holds.filter((h) => h.status !== "ACTIVE");
    view().innerHTML = `
      <h1>My bookings</h1>
      ${active.length ? `<div class="panel"><h2>Waiting for confirmation</h2>${active.map((h) => holdRow(h)).join("")}</div>` : ""}
      <h2 style="margin-top:24px">Tickets</h2>
      ${bookings.length ? bookings.map(ticket).join("") : `<div class="panel empty">No tickets yet. <a href="/trips">Search buses →</a></div>`}
      ${past.length ? `<div class="panel"><h2>Hold history</h2>${past.map((h) => holdRow(h)).join("")}</div>` : ""}`;
    wireActions(draw);
  };
  await draw();
  startTicking(() => draw().catch(() => {}));
}

render();
