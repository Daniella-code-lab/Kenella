"use strict";
// Kenella risk engine. Pure functions, no I/O, so it is easy to test.
// All user-facing messages are written in plain English for beginners.

const TAKER_FEE = 0.00055; // Bybit perpetual taker fee per side (verify against your exchange tier)
const SLIPPAGE = 0.0005;   // 0.05% estimate
const MAINT_MARGIN = 0.005; // rough 0.5%; real value depends on the exchange's risk tiers

function num(v, name, min, max) {
  const n = Number(v);
  if (!Number.isFinite(n) || n < min || n > max) {
    const e = new Error(`${name} must be a number between ${min} and ${max}`);
    e.status = 400;
    throw e;
  }
  return n;
}

const ngn = (n) => "₦" + Math.round(n).toLocaleString("en-NG");

/**
 * input: { price, bid?, ask?, fundingRate?, side:'long'|'short', riskNgn, stopPct, leverage,
 *          balanceNgn, fxRate, remainingTodayNgn, maxLeverage, locked }
 */
function plan(input) {
  const side = input.side === "short" ? "short" : "long";
  const price = num(input.price, "price", 0.0001, 1e9);
  const riskNgn = num(input.riskNgn, "riskNgn", 100, 1e8);
  const stopPct = num(input.stopPct, "stopPct", 0.1, 25);
  const leverage = num(input.leverage, "leverage", 1, 100);
  const balanceNgn = num(input.balanceNgn, "balanceNgn", 0, 1e10);
  const fx = num(input.fxRate, "fxRate", 1, 1e5);
  const remaining = Number.isFinite(+input.remainingTodayNgn) ? +input.remainingTodayNgn : Infinity;
  const maxLev = Number.isFinite(+input.maxLeverage) ? +input.maxLeverage : 5;
  const long = side === "long";

  const notionalNgn = riskNgn / (stopPct / 100);
  const notionalUsd = notionalNgn / fx;
  const qty = notionalUsd / price;
  const marginNgn = notionalNgn / leverage;
  const stopPrice = price * (long ? 1 - stopPct / 100 : 1 + stopPct / 100);
  const liqDistPct = Math.max(0.1, 100 / leverage - MAINT_MARGIN * 100);
  const liqPrice = price * (long ? 1 - liqDistPct / 100 : 1 + liqDistPct / 100);

  const fees = notionalNgn * TAKER_FEE * 2;
  const spreadFrac = input.bid > 0 && input.ask > 0 ? (input.ask - input.bid) / price : 0.0002;
  const spread = notionalNgn * spreadFrac;
  const slippage = notionalNgn * SLIPPAGE;
  const fr = Number.isFinite(+input.fundingRate) ? +input.fundingRate : 0.0001;
  const funding24h = notionalNgn * fr * 3 * (long ? 1 : -1); // 3 funding periods per day; negative = you receive
  const total = fees + spread + slippage + Math.max(funding24h, 0);
  const lossAtStop = riskNgn + fees + spread + slippage;

  const checks = [
    {
      code: "margin",
      ok: marginNgn <= balanceNgn,
      text: marginNgn <= balanceNgn
        ? `You'd put in ${ngn(marginNgn)} of your own money. You have ${ngn(balanceNgn)}.`
        : `This needs ${ngn(marginNgn)} of your own money but you only have ${ngn(balanceNgn)}.`,
    },
    {
      code: "daily",
      ok: lossAtStop <= remaining,
      text: lossAtStop <= remaining
        ? `If it fails you lose about ${ngn(lossAtStop)} including costs. That fits today's budget.`
        : `If it fails you lose about ${ngn(lossAtStop)} including costs. That is more than the ${ngn(Math.max(0, remaining))} left in today's budget.`,
    },
    {
      code: "liq",
      ok: liqDistPct > stopPct * 2,
      text: liqDistPct > stopPct * 2
        ? "Your exit point is far from the price where the exchange would force-close you."
        : "The exchange could force-close you almost as soon as your exit point is hit. Lower the leverage.",
    },
    {
      code: "lev",
      ok: leverage <= maxLev,
      text: leverage <= maxLev
        ? `Leverage ${leverage}x is within your own limit of ${maxLev}x.`
        : `Leverage ${leverage}x is above the ${maxLev}x limit you set for yourself.`,
    },
  ];

  let verdict = "ok";
  let message = "This trade fits your rules. A fast market can still jump past your exit price, so a loss can end up bigger than planned.";
  if (input.locked) {
    verdict = "block";
    message = "You've hit today's loss limit, so new trades are locked until tomorrow 7am.";
  } else if (checks.some((c) => !c.ok && (c.code === "margin" || c.code === "daily" || c.code === "lev" ||
             (c.code === "liq" && liqDistPct <= stopPct)))) {
    verdict = "block";
    message = "Kenella won't approve this one. Try a smaller loss amount, wider stop, or lower leverage.";
  } else if (!checks[2].ok || riskNgn / Math.max(balanceNgn, 1) > 0.02) {
    verdict = "warn";
    message = "Allowed, but risky. Most careful traders risk 1–2% of their money per trade or less.";
  }

  return {
    side, price, riskNgn, stopPct, leverage,
    notionalNgn, notionalUsd, qty, marginNgn, stopPrice, liqPrice, liqDistPct,
    riskPctOfBalance: balanceNgn > 0 ? (riskNgn / balanceNgn) * 100 : null,
    costs: { fees, spread, slippage, funding24h, total },
    breakEvenPct: (total / notionalNgn) * 100,
    lossAtStopNgn: lossAtStop,
    checks, verdict, message,
  };
}

// ---- Daily window: resets 07:00 Nigeria time (UTC+1, no DST) = 06:00 UTC ----
function dayStart(nowMs) {
  const d = new Date(nowMs);
  const s = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), 6, 0, 0);
  return s > nowMs ? s - 864e5 : s;
}
function lagosHour(ms) { return (new Date(ms).getUTCHours() + 1) % 24; }
function isLateNight(ms) { const h = lagosHour(ms); return h >= 23 || h < 2; }

function todayStatus(trades, dailyLimitNgn, nowMs) {
  const start = dayStart(nowMs);
  const closedToday = trades.filter((t) => t.status === "closed" && t.closedAt >= start)
    .sort((a, b) => a.closedAt - b.closedAt);
  const pnl = closedToday.reduce((s, t) => s + t.pnl, 0);
  let streak = 0;
  for (let i = closedToday.length - 1; i >= 0 && closedToday[i].pnl < 0; i--) streak++;
  const used = Math.max(0, -pnl);
  return {
    pnlNgn: pnl,
    usedNgn: used,
    remainingNgn: Math.max(0, dailyLimitNgn - used),
    limitNgn: dailyLimitNgn,
    locked: used >= dailyLimitNgn,
    closedToday: closedToday.length,
    lossStreak: streak,
    resetsAt: start + 864e5,
  };
}

// ---- Coach: only reports patterns with enough data ----
function coach(trades) {
  const cl = trades.filter((t) => t.status === "closed").sort((a, b) => a.closedAt - b.closedAt);
  const MIN = 8;
  if (cl.length < MIN) return { ready: false, have: cl.length, need: MIN };
  const rate = (a) => (a.length ? Math.round((a.filter((t) => t.pnl > 0).length / a.length) * 100) : null);
  const avg = (a, f) => (a.length ? a.reduce((s, t) => s + f(t), 0) / a.length : 0);
  const late = cl.filter((t) => t.lateNight);
  const afterLoss = cl.filter((t) => t.afterLoss);
  const calm = cl.filter((t) => !t.lateNight && !t.afterLoss);
  const notAfter = cl.filter((t) => !t.afterLoss);
  const groups = [
    { key: "all", label: "All trades", n: cl.length, winRate: rate(cl) },
    { key: "calm", label: "Calm trades (daytime, not after a loss)", n: calm.length, winRate: rate(calm) },
    { key: "afterLoss", label: "Within 10 minutes of a loss", n: afterLoss.length, winRate: rate(afterLoss) },
    { key: "late", label: "Late night (11pm–2am)", n: late.length, winRate: rate(late) },
  ];
  const insights = [];
  if (afterLoss.length >= 3 && notAfter.length) {
    const ratio = avg(afterLoss, (t) => t.riskNgn) / avg(notAfter, (t) => t.riskNgn);
    if (ratio > 1.3) insights.push({ icon: "🔥", text: `After a loss you risk ${ratio.toFixed(1)}× your usual amount. That is the "win it back" trap.` });
  }
  if (late.length >= 3) {
    const other = cl.filter((t) => !t.lateNight);
    insights.push({ icon: "🌙", text: `${late.length} of your trades were late at night. They won ${rate(late)}% vs ${rate(other)}% at other times.` });
  }
  if (cl.length >= 10) {
    const a = avg(cl.slice(0, 5), (t) => t.leverage), b = avg(cl.slice(-5), (t) => t.leverage);
    if (b > a * 1.5) insights.push({ icon: "⚡", text: `Your leverage is creeping up: ${a.toFixed(0)}x at the start, ${b.toFixed(0)}x in your last 5 trades.` });
  }
  return { ready: true, n: cl.length, groups, insights, note: "Small samples are noisy. Use these as prompts to look closer, not as verdicts." };
}

module.exports = { plan, todayStatus, coach, dayStart, isLateNight, ngn };
