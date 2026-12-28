# Leveraged Rotation Strategy — Project Notes & Runbook

_Last updated: 2026-06-23._

## What this is
An interactive dashboard plus automation for a leveraged-ETF swing strategy: a 70% "engine"
(TQQQ/SQQQ rotation driven by a hedge score) + 30% anchor sleeve (JEPQ by default; swappable to
JEPI/QYLD/SCHD/BIL/ADX). It backtests on dividend-adjusted data (2010–2026), computes risk/return
metrics, charts vs benchmarks (QQQ, TQQQ) and saved versions, sends live email/Telegram alerts,
and trades on Alpaca **paper** money.

## Links
- Repo (public): https://github.com/csreenath-rgb/TQQQSwingTrader
- Dashboard (GitHub Pages): https://csreenath-rgb.github.io/TQQQSwingTrader/
- Cloudflare Worker (paper proxy + config store): https://tqqq-paper-trader.csreenath-rgb.workers.dev

## Components
- `src/engine.js` — pure backtest engine (indicators, hedge score, target weights, metrics).
- `src/ui.js`, `src/template.html` — dashboard. `build.js` assembles `index.html` + `public/index.html`
  from `src/*` + `data/strategy_data.json`.
- `alerts/check_signal.py` — live signal checker (mirrors engine.js). Emails/Telegrams on allocation change.
- `alerts/paper_rebalance.py` — scheduled auto-rebalance; computes the active strategy target and POSTs to the Worker.
- `paper-worker/worker.js` + `rebalance.mjs` — Cloudflare Worker: proxies Alpaca paper API, stores
  dashboard config in KV, plans/executes rebalances (with band + idempotent stale-order cancel), `/orders` history.
- `.github/workflows/` — `ci.yml` (build+test+deploy Pages, gated on tests), `alerts.yml` (Fri signal check),
  `paper-rebalance.yml` (Fri auto-rebalance).
- `test/` — `test_engine.js`, `test_ui.js`, `test_paper.mjs`, `test_parity.js` (+ `parity_py.py`). All run by `npm test`.

## Where each secret / config lives (the recurring source of confusion)
- **Alpaca paper API keys** → Cloudflare Worker secrets `ALPACA_KEY` / `ALPACA_SECRET` (`wrangler secret put`). Never in the dashboard or repo.
- **Alpaca endpoint** → `paper-worker/wrangler.toml` → `ALPACA_BASE = https://paper-api.alpaca.markets`. Set once.
- **Worker access token** → Worker secret `ACCESS_TOKEN` (gate). The dashboard sends the same value; the Actions send it as `PAPER_ACCESS_TOKEN`. Do **not** commit the token value to this public repo — it lives only as the Worker secret, the GitHub `PAPER_ACCESS_TOKEN` secret, and your dashboard field.
- **Dashboard-driven config** → Cloudflare KV (binding `CONFIG`): the selected alert strategies + the active paper strategy. One-time: `wrangler kv namespace create CONFIG` → paste id into `wrangler.toml` → `wrangler deploy`.
- **GitHub repo secrets** (Settings → Secrets and variables → Actions): `PAPER_WORKER_URL`, `PAPER_ACCESS_TOKEN`, `SMTP_USER`, `SMTP_PASS` (Gmail App Password — not the account password), `ALERT_TO`, `TELEGRAM_BOT_TOKEN`, `TELEGRAM_CHAT_ID`. (`SMTP_HOST`/`SMTP_PORT` optional; default smtp.gmail.com:587 — the code tolerates empty values.)
- **Dashboard "Default on open"** → browser localStorage only; never touches automation.

## Strategy logic (engine.js ≡ check_signal.py, parity-tested)
- Hedge score `h = clip( (price<SMA ? wTrend) + (vol>volThresh ? wVol) + (RSI>overheat ? wRsiHot : RSI<oversold ? wRsiCold), 0, 1)`.
- Oversold veto: if `vetoRsiOversold` and RSI<oversold → h=0.
- Split: `enginePct` → engine vs anchor (1−enginePct). SQQQ fraction = interpolated lookup of h.
  TQQQ = engine·(1−sFrac), SQQQ = engine·sFrac, anchor = 1−engine.
- VIX safety: if `safetySwitch` and VIX>vixThresh → SQQQ sleeve → TLT.
- Whipsaw filter: if `whipsaw` and (ADX<adxThresh and/or ER<erThresh, per `whipsawDetector`) → whole engine → TLT.
- Trend buffer (Dec 2026, `trendBuffer` %, default 0 = off, max 8): the "price below its average" flag flips only when
  TQQQ is more than that far past the average on the other side. The Worker stores no state: it rebuilds the flag from
  about 620 sessions of history (`yahooJSON` 900 calendar days, `signal_tail.json` 620 rows). Tested equal to full history.
- Short only in bear markets (Dec 2026, `bearShortOnly`, default off): new targets use SQQQ only below the QQQ 200-day
  average. Otherwise that share goes to BIL. The schedule and band still govern changes to existing positions. Takes precedence over the VIX switch; the whipsaw filter still
  comes first. The Worker then also needs a live QQQ price and refuses to trade without one
  (the full dashboard dataset supplies the historical series).
- Rebalance modes: weekly / monthly / daily / **signal**. Signal mode trades only when total weight
  drift > `rebalanceBand`%. **This band is now honored live too** (was a backtest-only bug).
- Tax model (after-tax view, taxable account): the **strategy** realizes short/long-term gains on each
  rebalance (mostly short-term when rebalancing weekly). The **TQQQ / QQQ buy-&-hold baselines** are one lot,
  shown as the after-tax *liquidation value at every point* — short-term while held <1yr, long-term after
  (`engine.js: buyHoldAfterTax(eq, dates, p)`). The strategy uses FIFO lots and daily accrual with year-end settlement.
  A chart end date does not trigger a tax payment.

- Execution model (Dec 2026): `executeTiming: "nextOpen"` now fills at the **next session's open** using
  `tqqq_open` / `sqqq_open` / `tlt_open` (stored as adjusted close × same-day open/close; the anchor sleeve still
  uses close-to-close). Earlier versions filled at the signal day's close, which gave every trade the overnight
  gap for free and overstated returns badly (active strategy since Jun-2026: +24.6% simulated vs −16% next-open
  vs −5.8% actual). Tax holding period fixed to 252 trading days (= 1 calendar year).
- Live scheduling (Dec 2026): GitHub ran scheduled workflows 10–13 h late and skipped days, so **trading moved
  into the Cloudflare Worker** (`scheduled()` in `paper-worker/worker.js`, Cron Triggers in `wrangler.toml`:
  `0 13 * * 1-5` + retry `15 13 * * 1-5` UTC = before the 9:30 ET open in both EDT and EST). Each run: Alpaca
  market calendar (trading days only) → active strategy from KV → prices from Yahoo (fallback
  `data/signal_tail.json` via `DATA_URL`) that must end exactly on the previous session (never trades on stale
  data) → target via `src/engine.js` (same code as the backtest) → cadence gate (next-open semantics) → band →
  orders that fill at the open. At most one trade per session; every outcome is logged in KV (`/runs`, last 30).
  `POST /run-now` = dry-run preview (dashboard button "Preview scheduled trade"). Telegram from the Worker is
  optional (secrets `TELEGRAM_BOT_TOKEN`/`TELEGRAM_CHAT_ID`). The GitHub `paper-rebalance.yml` is now a
  **notifier only** (emails trades/errors from `/runs`, alarms if no run for >4 days) — it places no orders.
- The Paper panel overlays actual equity vs the active strategy simulated with next-open fills from the same
  start equity, and lists the scheduler's recent runs; gaps between the two lines are execution effects.
- Signal alerts also run in the Worker (`signalAlerts()`; crons `30 21` + retry `15 22` UTC weekdays = after the
  close, using that day's completed close). Same rules as `check_signal.py`: per alert strategy (falls back to the
  active one), alert when the target moves more than its band (signal mode) or 0.5%; "settings changed" note;
  state in KV `alertState` (seeded once from `alerts/state.json` via `STATE_URL`); messages logged to KV `alerts`.
  Telegram is sent instantly by the Worker (secrets `TELEGRAM_BOT_TOKEN`/`TELEGRAM_CHAT_ID`); email is sent by the
  GitHub notifier (`paper-rebalance.yml`) from `/alerts` + `/runs`. Optional secret `GH_DISPATCH_TOKEN`
  (fine-grained, Actions read & write) lets the Worker start that notifier immediately. `alerts.yml` is now
  manual-only (fallback). Endpoints: `/alerts`, `POST /alerts-now` (dry preview), `POST /notify-test`.
  Cloudflare Free plan limits cron triggers per account (we use 3, consolidated below).
- Execution timing is honored live (Dec 2026). `executeTiming: "nextOpen"` → `autoRebalance` at `0,15 13` UTC
  (orders fill at the open). `executeTiming: "sameClose"` → `closeRebalance` on `*/5 16-20` UTC: exits immediately
  unless the active strategy is same-day; otherwise acts once when Alpaca's clock says the close is 10–20 min away
  (DST + half-days handled), uses today's live price (≤20 min old, else no trade) as the provisional close via
  `patchToday`, same cadence/band rules as the backtest's same-day mode, market orders that fill immediately.
  The morning job skips same-day strategies (no double trade). The backtest models the
  ~15 min gap with `closeFill` (next bullet). Alerts run at `15,45 21` UTC (retry at :45 reports errors).
- Near-close fills in the backtest (Dec 2026, `closeFill`: "realistic" = dashboard default, "exact" = old behaviour; also
  what the engine does if the setting is absent). Daily data has no 3:45 PM price, so the last ~20 minutes are simulated:
  the signal is computed and filled at close/(1+move), then the new holdings earn the move. 15 seeded runs; the chart
  shows path zero for stable history and the note gives the range. Size of the move = 19% of the trailing
  20-day daily standard deviation, fat-tailed (Student t, 5 degrees of freedom), uncorrelated with the day so far.
  Calibration on Yahoo TQQQ bars: hourly 15:30->close, 722 sessions Jan 2024-Dec 2026, ratio 0.237 (scaled by
  sqrt(20/30) = 0.19), kurtosis 10; 5-minute 15:40->close, 58 sessions Oct-Dec 2026, ratio 0.161. Simplifications:
  VIX and ADX use the previous completed session, the anchor/TLT/BIL earn the full day before the trade, QQQ moves one third of TQQQ.
  The Paper panel overlay keeps "exact" (a single simulated path over a few weeks is noise).
- Historical results before the fixed-path change, not current dashboard output. Backtest of the active strategy 2011-Dec 24 2026, pretax, realistic fills unless stated (yearly return / Sharpe / worst
  drop / QQQ up-down capture / trades per year): exact close 42.5% / 1.09 / -35% / 118-100 / 47; current 38.2% / 1.02 /
  -39% / 116-101 / 47 (15 runs: 32.9-42.4%); 5% buffer 41.6% / 1.06 / -37% / 121-104 / 29 (38.4-43.8%); bear-only shorts
  44.4% / 1.07 / -38% / 159-146 / 47; both 44.8% / 1.06 / -36% / 160-147 / 29. The buffer lost to the current rules in
  2014-16 and 2017-19; bear-only shorts mostly add market exposure (beta 0.78 -> 1.21). Earlier research quoted 35.5% for
  the current strategy: it used a larger move (0.226) and an artificial end-of-day reversal, so it was too pessimistic.
- Plan: both new settings stay off for the live paper strategy; save variants as extra versions, compare for 2-3 months.
- Source of truth for the active strategy is the Worker (`/config` → activeStrategy): the dashboard opens on it
  (unless a "Default on open" is chosen) and the manual Rebalance button follows it.

- Comparing the account with the simulation (Dec 2026 investigation): the main chart replays the *active*
  strategy over its whole window; the account may have traded other strategies before (`activeSince` /
  `activeHistory` in the Worker config record every switch). The Paper panel overlay therefore simulates the active
  strategy only from the day it became active, at the account's equity that day, with the strategy's own timing,
  pretax and cost-free, plus TQQQ/QQQ buy-and-hold from the account start. Measured Dec 11–24 (same-day strategy,
  Worker-driven): simulated −1.24% vs actual −1.70%. Jun 17–Dec 24: execution timing dominated (same-day vs
  next-open ≈ 35 points for both strategy variants).
- Refresh-data commit bug (fixed Dec 2026): build.js rewrote the tracked `index.html`, so `git pull --rebase`
  refused ("unstaged changes") and data commits never landed after June; the workflow now discards that file
  before pulling and fails loudly if the push still doesn't land.
- Worker hardening (Dec 2026): Yahoo bars with missing fields are repaired instead of dropped (`buildSeries`;
  a carried-forward VIX on the latest bar still blocks trading); every cron tick logs one line; `[observability]`
  persists Worker logs in the Cloudflare dashboard (diagnoses missed/killed runs such as 2026-12-18).

- Paper-account realism (Dec 2026): Worker `/dividends` compares distributions paid (Yahoo, with price-only
  factors 1 − dividend/prior close) with dividends credited (Alpaca account activities). If none were credited,
  the Paper panel's simulated and TQQQ/QQQ lines use price-only returns via the engine's optional `*_px` overrides
  (signals still use adjusted prices; main chart stays total-return). Worker `/fills` returns every fill;
  `Engine.fifoTax` estimates tax on them (first-in first-out lots, long-term = held more than a year, yearly ST/LT
  netting, character-preserving loss carry-forward; no wash sales, $3k offset or state tax) and the Paper panel
  draws "Actual after-tax (estimated)" = equity − tax owed on gains realized so far, at the active strategy's rates.

## Backtest ↔ live parity guarantee
Two implementations are kept identical: `engine.js` (backtest) and `check_signal.py` (live).
`test/test_parity.js` (in `npm test` and CI) drives BOTH with identical inputs — 21 target-logic cases
(every trigger), the buffered trend state, 60 full evaluations with both new settings, plus all 5 indicators over ~1,500 real bars — and fails on any divergence
(worst observed delta 1.4e-14). Run: `npm test` or `npm run test:parity` (needs python3; skips cleanly if absent).

## Deploy runbook
1. `npm test` → expect ALL ENGINE / UI / PAPER / PARITY TESTS PASSED.
2. Worker (after any `paper-worker/*` change): `cd paper-worker && wrangler deploy`.
   After any `owner/schema.sql` change, first run `npx wrangler d1 execute tqqq-dashboard-owner --remote --file ../owner/schema.sql` (safe to repeat).
   Deploy the Worker BEFORE saving strategies from a dashboard that has new settings: the old Worker rejects unknown ones.
   One-time KV: `wrangler kv namespace create CONFIG` → put the id in `wrangler.toml` → deploy.
3. Dashboard + scripts + workflows: `git add -A && git commit -m "..." && git pull --rebase origin main && git push`.
   CI re-tests and republishes Pages. (`alerts.yml` commits `alerts/state.json` each run, so pushes
   usually need `git pull --rebase` first — non-fast-forward.)

## Operations (no commits needed once deployed)
- **Switch alert strategies:** dashboard → Live rebalance alerts → tick strategies (auto-saves to the Worker). Each alerts by name.
- **Switch active paper strategy:** dashboard → Paper trading → "Active strategy" dropdown (auto-saves to the Worker; drives the manual button and the scheduled rebalance).
- **Manual paper rebalance:** Paper panel → Rebalance button (honors the band).
- **Trade history:** Paper panel → Trade history button (Worker `/orders`, last 50).
- **Default fallback** (if the Worker has no config): `alerts/strategy_config.json` (settable via dashboard "Export default config" + commit; optional).

- **"Signed out" in the Paper panel:** dashboard sign-ins last 8 hours and the access token is never stored; sign in again. Other
  account errors show the Worker's or Alpaca's own message. Scheduled trades and alerts do not depend on this sign-in.

## Notifications (Gmail SMTP via GitHub Actions; scheduled-only by design)
- Scheduled auto-rebalance → email + Telegram with trade details, only when orders are actually placed.
- Alert-settings change → "settings changed" email at the next scheduled alert run (signature compared in `state.json`).
- Live signal change → email/Telegram on allocation change.
- NOT built: instant emails for the manual button / instant config change (would require the Worker to send via an email API such as Resend). Deferred per choice.

## Pending / optional follow-ups
- Instant (Worker-sent) emails for the manual rebalance + config changes (needs Resend or similar).
- Multi-account paper rebalancing (one Alpaca account per strategy).

## Environment note (Claude sessions only)
Claude's in-session Linux sandbox intermittently truncates files on read, so in-sandbox `node`/`npm test`
can spuriously fail. The user's real disk (C:\) is authoritative; reliable build/test/deploy happens on the
user's machine. This does not affect the deployed system. Reliable in-sandbox writes use bash heredocs;
verify via the Read tool or git HEAD.
