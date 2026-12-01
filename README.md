# Kenella

Risk-first trading co-pilot for beginners. Zero dependencies: Node 18+ only.

## Run it
    node server.js          # http://localhost:3000  (landing page = /, app = /app)
    node test/smoke.js      # backend tests

## Deploy (Render / Railway / any VPS)
1. Upload this folder. Start command: `node server.js`
2. Set env vars from `.env.example` (`NODE_ENV=production`, `ADMIN_TOKEN`, `DB_FILE`).
3. Put `DB_FILE` on a persistent disk. Without one, data is lost on every redeploy.
4. Serve over HTTPS (Render/Railway do this for you).
5. Read the waitlist: `curl -H "x-admin-token: YOUR_TOKEN" https://yoursite/api/admin/waitlist`

## What is real today
Accounts (scrypt passwords, HttpOnly cookie sessions), waitlist, live Bybit prices (server-side, falls back to sample prices),
server-checked trade planning, daily loss lock (resets 07:00 Nigeria time), journal, coach, account deletion.

## What is NOT built yet (marked "coming soon" on the site)
Exchange connection, WhatsApp alerts, bots, copy trading, P2P/Telegram scam checks, payments.

## Before you take real users
- Move `lib/store.js` to Postgres (Supabase is easiest). The JSON file is for early access only.
- Add email verification + password reset (needs an email service such as Resend).
- Add a Privacy Policy and Terms page. Take legal advice on Nigerian SEC rules for digital assets.
- Add Paystack for the Pro plan once you have paying demand.
