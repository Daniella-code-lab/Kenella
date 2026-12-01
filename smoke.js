"use strict";
// Kenella smoke test: starts the server on a spare port with a throwaway
// database, checks the main endpoints, then shuts down.
// Run with:  node test/smoke.js   (or: npm test)
const { spawn } = require("child_process");
const fs = require("fs");
const os = require("os");
const path = require("path");

const PORT = 3107;
const BASE = `http://localhost:${PORT}`;
const tmpDb = path.join(os.tmpdir(), `kenella-smoke-${Date.now()}.json`);

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

async function main() {
  const child = spawn(process.execPath, ["server.js"], {
    cwd: path.join(__dirname, ".."),
    env: { ...process.env, PORT: String(PORT), DB_FILE: tmpDb, NODE_ENV: "test" },
    stdio: "pipe",
  });
  let passed = 0;
  const check = (name, ok) => {
    console.log(`${ok ? "PASS" : "FAIL"}  ${name}`);
    if (ok) passed++;
    return ok;
  };
  try {
    // wait for the server to come up
    let up = false;
    for (let i = 0; i < 30 && !up; i++) {
      try { up = (await fetch(`${BASE}/api/health`)).ok; } catch (e) { await wait(300); }
    }
    if (!check("server starts and /api/health responds", up)) throw new Error("server did not start");

    const landing = await fetch(`${BASE}/`);
    check("landing page loads at /", landing.ok && (await landing.text()).includes("Kenella"));

    const app = await fetch(`${BASE}/app`);
    check("app page loads at /app", app.ok);

    const wl = await fetch(`${BASE}/api/waitlist`, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: "smoke@test.com", exchange: "Bybit" }),
    });
    check("waitlist accepts an email", wl.ok);

    const su = await fetch(`${BASE}/api/auth/signup`, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: "smoke@test.com", password: "smoketest123" }),
    });
    const cookie = su.headers.get("set-cookie") || "";
    check("signup creates an account and a session cookie", su.ok && cookie.includes("kn_sid="));

    const planRes = await fetch(`${BASE}/api/plan`, {
      method: "POST", headers: { "Content-Type": "application/json", Cookie: cookie },
      body: JSON.stringify({ pair: "BTC", side: "long", riskNgn: 2000, stopPct: 2 }),
    });
    const plan = await planRes.json();
    check("risk plan calculates a position (₦2,000 risk at 2% stop = ₦100,000)",
      planRes.ok && Math.round(plan.notionalNgn) === 100000);

    console.log(`\n${passed}/6 checks passed`);
    if (passed !== 6) process.exitCode = 1;
  } finally {
    child.kill();
    try { fs.unlinkSync(tmpDb); } catch (e) {}
  }
}

main().catch((e) => { console.error("Smoke test error:", e.message); process.exit(1); });
