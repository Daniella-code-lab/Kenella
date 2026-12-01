"use strict";
// Kenella server. Zero dependencies: just `node server.js` (Node 18+).
const http = require("http");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { db, save, flushNow } = require("./lib/store");
const risk = require("./lib/risk");

const PORT = +process.env.PORT || 3000;
const PROD = process.env.NODE_ENV === "production";
const ADMIN_TOKEN = process.env.ADMIN_TOKEN || ""; // set this to read the waitlist
const PUBLIC = path.join(__dirname, "public");
const SESSION_MS = 30 * 864e5;

/* ---------------- helpers ---------------- */
const MIME = { ".html": "text/html; charset=utf-8", ".js": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml", ".png": "image/png", ".ico": "image/x-icon", ".txt": "text/plain" };
const sha = (s) => crypto.createHash("sha256").update(s).digest("hex");
const rid = () => crypto.randomBytes(12).toString("hex");

function send(res, status, body, headers) {
  const isObj = typeof body === "object" && !Buffer.isBuffer(body);
  res.writeHead(status, Object.assign({
    "Content-Type": isObj ? "application/json; charset=utf-8" : "text/plain",
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "same-origin",
    "X-Frame-Options": "DENY",
    "Cache-Control": "no-store",
  }, headers));
  res.end(isObj ? JSON.stringify(body) : body);
}
function fail(status, message) { const e = new Error(message); e.status = status; return e; }

function readJson(req) {
  return new Promise((resolve, reject) => {
    if (!/application\/json/i.test(req.headers["content-type"] || "")) return reject(fail(415, "Send JSON"));
    let size = 0, chunks = [];
    req.on("data", (c) => { size += c.length; if (size > 20000) { reject(fail(413, "Too large")); req.destroy(); } else chunks.push(c); });
    req.on("end", () => { try { resolve(JSON.parse(Buffer.concat(chunks).toString() || "{}")); } catch (e) { reject(fail(400, "Bad JSON")); } });
    req.on("error", reject);
  });
}

// simple in-memory rate limiter: key -> [timestamps]
const hits = new Map();
function limit(key, max, windowMs) {
  const now = Date.now(), arr = (hits.get(key) || []).filter((t) => now - t < windowMs);
  if (arr.length >= max) throw fail(429, "Too many tries. Please wait a few minutes.");
  arr.push(now); hits.set(key, arr);
}
setInterval(() => { const now = Date.now(); for (const [k, v] of hits) if (!v.some((t) => now - t < 3600e3)) hits.delete(k); }, 600e3).unref();

const ip = (req) => (req.headers["x-forwarded-for"] || "").split(",")[0].trim() || req.socket.remoteAddress || "?";
const EMAIL_RE = /^[^\s@]{1,64}@[^\s@]{1,255}\.[^\s@]{2,}$/;

/* ---------------- passwords & sessions ---------------- */
function hashPw(pw, salt) { return crypto.scryptSync(pw, salt, 64).toString("hex"); }
function cookieOpts(req) {
  const secure = PROD || req.headers["x-forwarded-proto"] === "https";
  return `Path=/; HttpOnly; SameSite=Lax; Max-Age=${SESSION_MS / 1000}${secure ? "; Secure" : ""}`;
}
function startSession(req, res, uid) {
  const token = crypto.randomBytes(32).toString("hex");
  db.sessions[sha(token)] = { uid, exp: Date.now() + SESSION_MS };
  save();
  return { "Set-Cookie": `kn_sid=${token}; ${cookieOpts(req)}` };
}
function getUser(req) {
  const m = /(?:^|;\s*)kn_sid=([a-f0-9]{64})/.exec(req.headers.cookie || "");
  if (!m) return null;
  const s = db.sessions[sha(m[1])];
  if (!s || s.exp < Date.now()) return null;
  return db.users.find((u) => u.id === s.uid) || null;
}
function needUser(req) { const u = getUser(req); if (!u) throw fail(401, "Please log in"); return u; }
const publicUser = (u) => ({ email: u.email, settings: u.settings });

const DEFAULTS = { balanceNgn: 100000, dailyLimitNgn: 5000, maxLeverage: 3, fxRate: 1550, onboarded: false };
function cleanSettings(body, cur) {
  const out = Object.assign({}, cur);
  const pick = (k, min, max) => { if (body[k] !== undefined) { const n = Number(body[k]); if (!Number.isFinite(n) || n < min || n > max) throw fail(400, `${k} is out of range`); out[k] = n; } };
  pick("balanceNgn", 0, 1e10); pick("dailyLimitNgn", 100, 1e9); pick("maxLeverage", 1, 50); pick("fxRate", 1, 1e5);
  if (body.onboarded !== undefined) out.onboarded = !!body.onboarded;
  return out;
}

/* ---------------- prices (server-side, so no browser CORS problems) ---------------- */
const STATIC = { BTC: 67240, ETH: 3520, SOL: 172 };
let priceCache = { at: 0, data: null };
async function getPrices() {
  if (priceCache.data && Date.now() - priceCache.at < 10000) return priceCache.data;
  const out = {}; let live = 0;
  await Promise.all(Object.keys(STATIC).map(async (s) => {
    try {
      const ctl = new AbortController(); const t = setTimeout(() => ctl.abort(), 4000);
      const r = await fetch(`https://api.bybit.com/v5/market/tickers?category=linear&symbol=${s}USDT`, { signal: ctl.signal });
      clearTimeout(t);
      const x = (await r.json()).result.list[0];
      out[s] = { price: +x.lastPrice, bid: +x.bid1Price, ask: +x.ask1Price, fundingRate: +x.fundingRate, live: true };
      if (!(out[s].price > 0)) throw new Error("bad price");
      live++;
    } catch (e) { out[s] = { price: STATIC[s], bid: null, ask: null, fundingRate: null, live: false }; }
  }));
  priceCache = { at: Date.now(), data: { prices: out, live: live === 3, at: Date.now() } };
  return priceCache.data;
}

/* ---------------- API routes ---------------- */
function statusFor(u) { return risk.todayStatus(db.trades.filter((t) => t.uid === u.id), u.settings.dailyLimitNgn, Date.now()); }
const tradeView = (t) => { const { uid, ...r } = t; return r; };

const routes = {
  "GET /api/health": async () => ({ ok: true, time: Date.now() }),

  "POST /api/waitlist": async (req) => {
    limit("wl:" + ip(req), 5, 3600e3);
    const b = await readJson(req);
    const email = String(b.email || "").trim().toLowerCase();
    if (!EMAIL_RE.test(email)) throw fail(400, "Please enter a valid email address");
    if (!db.waitlist.some((w) => w.email === email)) {
      db.waitlist.push({ email, exchange: String(b.exchange || "").slice(0, 40), experience: String(b.experience || "").slice(0, 40), at: Date.now() });
      save();
    }
    return { ok: true }; // same reply whether new or duplicate, so emails can't be probed
  },

  "POST /api/auth/signup": async (req, res) => {
    limit("auth:" + ip(req), 10, 15 * 60e3);
    const b = await readJson(req);
    const email = String(b.email || "").trim().toLowerCase();
    const pw = String(b.password || "");
    if (!EMAIL_RE.test(email)) throw fail(400, "Please enter a valid email address");
    if (pw.length < 8 || pw.length > 200) throw fail(400, "Password must be at least 8 characters");
    if (db.users.some((u) => u.email === email)) throw fail(409, "That email already has an account. Try logging in.");
    const salt = crypto.randomBytes(16).toString("hex");
    const u = { id: rid(), email, salt, hash: hashPw(pw, salt), settings: Object.assign({}, DEFAULTS), createdAt: Date.now() };
    db.users.push(u); save();
    return { _headers: startSession(req, res, u.id), user: publicUser(u) };
  },

  "POST /api/auth/login": async (req, res) => {
    limit("auth:" + ip(req), 10, 15 * 60e3);
    const b = await readJson(req);
    const email = String(b.email || "").trim().toLowerCase();
    const u = db.users.find((x) => x.email === email);
    const salt = u ? u.salt : "0".repeat(32); // do the work either way so timing doesn't reveal if the email exists
    const h = Buffer.from(hashPw(String(b.password || ""), salt), "hex");
    const ok = u && crypto.timingSafeEqual(h, Buffer.from(u.hash, "hex"));
    if (!ok) throw fail(401, "Wrong email or password");
    return { _headers: startSession(req, res, u.id), user: publicUser(u) };
  },

  "POST /api/auth/logout": async (req) => {
    const m = /(?:^|;\s*)kn_sid=([a-f0-9]{64})/.exec(req.headers.cookie || "");
    if (m) { delete db.sessions[sha(m[1])]; save(); }
    return { _headers: { "Set-Cookie": "kn_sid=; Path=/; Max-Age=0" }, ok: true };
  },

  "GET /api/me": async (req) => { const u = needUser(req); return { user: publicUser(u), status: statusFor(u) }; },

  "PUT /api/settings": async (req) => {
    const u = needUser(req); const b = await readJson(req);
    u.settings = cleanSettings(b, u.settings); save();
    return { user: publicUser(u), status: statusFor(u) };
  },

  "GET /api/prices": async (req) => { needUser(req); return getPrices(); },

  "POST /api/plan": async (req) => {
    const u = needUser(req); const b = await readJson(req);
    return computePlan(u, b);
  },

  "GET /api/trades": async (req) => {
    const u = needUser(req);
    return { trades: db.trades.filter((t) => t.uid === u.id).sort((a, b) => b.createdAt - a.createdAt).slice(0, 200).map(tradeView), status: statusFor(u) };
  },

  "POST /api/trades": async (req) => {
    const u = needUser(req); const b = await readJson(req);
    const p = await computePlan(u, b);
    if (p.verdict === "block") throw fail(422, p.message); // server re-checks, never trusts the browser
    const now = Date.now();
    const last = db.trades.filter((t) => t.uid === u.id && t.status === "closed").sort((a, b) => b.closedAt - a.closedAt)[0];
    const t = {
      id: rid(), uid: u.id, status: "open", createdAt: now,
      pair: p.pair, side: p.side, entry: p.price, stopPct: p.stopPct, leverage: p.leverage,
      riskNgn: p.riskNgn, notionalNgn: p.notionalNgn, marginNgn: p.marginNgn, stopPrice: p.stopPrice,
      lateNight: risk.isLateNight(now),
      afterLoss: !!(last && last.pnl < 0 && now - last.closedAt <= 10 * 60e3),
    };
    db.trades.push(t); save();
    return { trade: tradeView(t), status: statusFor(u) };
  },

  "POST /api/trades/close": async (req) => {
    const u = needUser(req); const b = await readJson(req);
    const t = db.trades.find((x) => x.id === b.id && x.uid === u.id && x.status === "open");
    if (!t) throw fail(404, "Open trade not found");
    const amt = Number(b.amountNgn);
    if (!Number.isFinite(amt) || amt < 0 || amt > 1e9) throw fail(400, "Enter the amount as a positive number");
    if (b.outcome !== "profit" && b.outcome !== "loss") throw fail(400, "Choose profit or loss");
    t.pnl = b.outcome === "loss" ? -amt : amt; t.status = "closed"; t.closedAt = Date.now(); save();
    return { trade: tradeView(t), status: statusFor(u) };
  },

  "POST /api/trades/cancel": async (req) => {
    const u = needUser(req); const b = await readJson(req);
    const i = db.trades.findIndex((x) => x.id === b.id && x.uid === u.id && x.status === "open");
    if (i < 0) throw fail(404, "Open trade not found");
    db.trades.splice(i, 1); save();
    return { ok: true, status: statusFor(u) };
  },

  "GET /api/coach": async (req) => { const u = needUser(req); return risk.coach(db.trades.filter((t) => t.uid === u.id)); },

  "POST /api/account/delete": async (req, res) => { // lets users erase their own data
    const u = needUser(req); const b = await readJson(req);
    if (b.confirm !== "DELETE") throw fail(400, 'Type DELETE to confirm');
    db.trades = db.trades.filter((t) => t.uid !== u.id);
    for (const k of Object.keys(db.sessions)) if (db.sessions[k].uid === u.id) delete db.sessions[k];
    db.users = db.users.filter((x) => x.id !== u.id); save();
    return { _headers: { "Set-Cookie": "kn_sid=; Path=/; Max-Age=0" }, ok: true };
  },

  "GET /api/admin/waitlist": async (req) => {
    const a = Buffer.from(String(req.headers["x-admin-token"] || "")), b = Buffer.from(ADMIN_TOKEN);
    if (!ADMIN_TOKEN || a.length !== b.length || !crypto.timingSafeEqual(a, b)) throw fail(404, "Not found");
    return { count: db.waitlist.length, waitlist: db.waitlist };
  },
};

async function computePlan(u, b) {
  const pair = ["BTC", "ETH", "SOL"].includes(b.pair) ? b.pair : null;
  if (!pair) throw fail(400, "Choose BTC, ETH or SOL");
  const { prices, live } = await getPrices();
  const m = prices[pair], st = statusFor(u), s = u.settings;
  const p = risk.plan({
    price: m.price, bid: m.bid, ask: m.ask, fundingRate: m.fundingRate,
    side: b.side, riskNgn: b.riskNgn, stopPct: b.stopPct, leverage: b.leverage === undefined ? s.maxLeverage : b.leverage,
    balanceNgn: s.balanceNgn, fxRate: s.fxRate, remainingTodayNgn: st.remainingNgn, maxLeverage: s.maxLeverage, locked: st.locked,
  });
  p.pair = pair; p.livePrice = m.live; p.pricesLive = live;
  return p;
}

/* ---------------- static files ---------------- */
function serveStatic(req, res) {
  let p = decodeURIComponent(new URL(req.url, "http://x").pathname);
  if (p === "/") p = "/index.html";
  else if (p === "/app") p = "/app.html";
  const file = path.normalize(path.join(PUBLIC, p));
  if (!file.startsWith(PUBLIC + path.sep)) return send(res, 403, "Forbidden");
  fs.readFile(file, (err, data) => {
    if (err) return send(res, 404, "Not found");
    send(res, 200, data, {
      "Content-Type": MIME[path.extname(file)] || "application/octet-stream",
      "Cache-Control": "no-cache",
      "Content-Security-Policy": "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src https://fonts.gstatic.com; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'",
    });
  });
}

/* ---------------- server ---------------- */
const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, "http://x");
    if (url.pathname.startsWith("/api/")) {
      const h = routes[`${req.method} ${url.pathname}`];
      if (!h) throw fail(404, "Not found");
      const out = await h(req, res);
      const headers = out && out._headers; if (out) delete out._headers;
      return send(res, 200, out, headers);
    }
    if (req.method !== "GET" && req.method !== "HEAD") return send(res, 405, "Method not allowed");
    serveStatic(req, res);
  } catch (e) {
    if (!e.status) console.error(e);
    send(res, e.status || 500, { error: e.status ? e.message : "Something went wrong on our side" });
  }
});

if (require.main === module) {
  server.listen(PORT, () => console.log(`Kenella running on http://localhost:${PORT}`));
  const bye = () => { try { flushNow(); } catch (e) {} process.exit(0); };
  process.on("SIGINT", bye); process.on("SIGTERM", bye);
}
module.exports = server;
