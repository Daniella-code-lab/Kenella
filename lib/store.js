"use strict";
// Tiny JSON-file database. Fine for early access (hundreds of users).
// Swap this module for Postgres/Supabase later: server.js only uses these functions.
const fs = require("fs");
const path = require("path");

const FILE = process.env.DB_FILE || path.join(__dirname, "..", "data", "db.json");
let db = { users: [], sessions: {}, trades: [], waitlist: [] };
let timer = null;

function load() {
  try { db = Object.assign(db, JSON.parse(fs.readFileSync(FILE, "utf8"))); } catch (e) { /* first run */ }
  fs.mkdirSync(path.dirname(FILE), { recursive: true });
}
function flushNow() {
  const tmp = FILE + ".tmp";
  fs.writeFileSync(tmp, JSON.stringify(db));
  fs.renameSync(tmp, FILE); // atomic replace, so a crash never leaves a half-written file
}
function save() {
  if (timer) return;
  timer = setTimeout(() => { timer = null; try { flushNow(); } catch (e) { console.error("db write failed", e.message); } }, 150);
}
load();

module.exports = {
  db, save, flushNow,
  now: () => Date.now(),
};
