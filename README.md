# Leveraged Rotation Strategy — Backtest Dashboard & Live Alerts

## Review of f309860 · 28 December 2026

- Cancellation freezes further submissions while accepted tickets remain monitored. Changed fill quantities create progress records without extra messages. Closed previews use the broker's next opening session and the latest complete signal. Missing intraday ranges cannot be repaired with a single quote.
- Invalid controls block simulation, saving, publishing and export. Manual alerts compare the full target weights. The displayed percentages are rounded only for presentation.
- The bear-market filter applies at target evaluation. Existing holdings can persist between evaluations or inside the drift band. BIL hedge and anchor allocations are shown separately while execution combines them.
- The near-close chart uses path zero of 15 seeded simulations and displays the range across the 15 paths. Historical decisions approximate ADX and VIX using the preceding session. They do not reconstruct observed intraday quotes.
- Taxable performance subtracts daily outstanding tax on realized gains and income. Modeled year-end payments reduce invested capital. Selecting an earlier end date does not cause payment.

Regression coverage is in `test/followup.test.mjs`, `test/recovery.test.mjs`, the engine and dashboard suites and `test/test_notify.py`. Exercise order paths only with simulated accounts for release verification.

## Follow-up to the review of da97f85

1. Recovery keeps replacement tickets under read-only observation, checks quick fills up to twice and pages through outstanding sessions. An unfinished plan after close remains frozen for review. No new order is authorized by a dashboard read.
2. The Worker uses the same full price history as the dashboard, appending only newer bars on the established price scale. The full dataset is required. Invalid ranges, stale live quotes and missing calendar sessions block affected calculations. A closed-market preview uses the latest verified completed session.
3. Paper comparisons use closing equity from the first eligible session as the baseline. Incomplete fills, unmatched opening lots and missing dividend evidence suppress tax estimates. Use **Publish selected alerts** to reconcile local selections after adding, removing or editing versions. No subscription is silently changed by a version edit.
4. Modeled income purchases include turnover and fees and appear separately from rebalances. They are a backtest assumption. Strategy and paper lots use first-in, first-out accounting. All holding periods switch to long-term only after the calendar anniversary.

Run `node --test test/reliability.test.mjs test/recovery.test.mjs` for the regression scenarios. Tests use local account fixtures and never submit broker orders.

## Reliability update · 28 December 2026

1. Refresh and signal checks verify completed trading sessions against exchange calendars. Recovery rechecks broker activity between submissions and continues monitoring outstanding tickets in review mode with submissions frozen.
2. The dashboard retains the Worker selection, checks alignment after version changes and marks stale order history. Incomplete dividend evidence suspends comparison lines.
3. Saved version IDs separate same-name alerts. Invalid alerts report partial coverage. Cloudflare D1 commits the checkpoint and outgoing events together before delivery. Apply the additive tables in `owner/schema.sql` before deploying the Worker.
4. Comparisons share the risk-free rate. Reported taxes follow annual deductions from remaining capital. Benchmark gain classification follows holding time. Statistics distinguish evaluations from trades and troughs from recoveries.

Install `exchange-calendars==4.13.4` for Python checks. Run `npm test`, `npm run test:backup`, `python -m unittest discover -s test -p "test_*.py"`, `node --test test/*.test.mjs` and `node test/owner.mjs`. Use mocked accounts for order and notification scenarios. Verify hosted charts with read-only requests and compare execution records before and after deployment.

An interactive dashboard that **simulates, backtests, and tunes** a TQQQ/SQQQ leveraged
"engine" + a **swappable income/anchor sleeve** (JEPQ/JEPI/QYLD/SCHD/BIL/ADX), with an
optional **whipsaw filter** (ADX / Efficiency-Ratio → TLT), **after-tax** modeling, and
**email + Telegram alerts** when a rebalance is due. Benchmarked vs **QQQ** and **TQQQ**.

> **New here? Start with [ONBOARDING.md](ONBOARDING.md)** — a quick front door for using the
> dashboard and standing up your own copy. For the full walkthrough, see the printable
> [Onboarding & Usage Guide](ONBOARDING_AND_USAGE_GUIDE.docx).

## Repository layout

```
src/engine.js        Backtest engine (pure, dependency-free)
src/ui.js            Dashboard UI logic
src/template.html    HTML + CSS shell (placeholders for engine/ui/data)
data/strategy_data.json   Dividend-adjusted daily prices 2010–2026 + TQQQ OHLC (Yahoo)
build.js             Assembles src + data -> index.html (and public/index.html)
test/test_engine.js  Engine unit tests (buy&hold parity, metrics, tax, rebalance modes)
test/test_ui.js      Headless DOM smoke tests (jsdom)
ci/notify_failure.py CI failure -> emails the repo admin
alerts/check_signal.py     Live signal checker + email/Telegram sender (stdlib only)
alerts/strategy_config.json  Strategy parameters for the alert workflow
paper-worker/        Cloudflare Worker for Alpaca paper trading (deploy separately)
.github/workflows/ci.yml      Build -> test -> deploy (only if tests pass) -> email on fail
.github/workflows/alerts.yml  Scheduled rebalance alerts
index.html           Built dashboard (generated by build.js; open it directly to use)
```

## Develop locally

```
npm install          # installs jsdom (for UI tests)
npm run build        # regenerate index.html from src/ + data/
npm test             # build + run engine and UI test suites
```

Edit the dashboard in `src/`. Run `npm run build` to refresh `index.html`. Never hand-edit
`index.html` — it is generated.

## Continuous integration & deployment (CI/CD)

`.github/workflows/ci.yml` runs on every push and pull request to `main`:

1. **Build** `index.html` from source.
2. **Test** — engine unit tests, headless UI smoke tests, and an alert-script compile check.
3. **Deploy** to GitHub Pages **only if every test passes**. If any test fails, the deploy
   steps are skipped (the change is **not** published) and `ci/notify_failure.py` **emails the
   repo admin** the commit, run link, and failing test output.

So a change that breaks the dashboard never reaches the live site. Pull requests run the same
tests (turn on branch protection requiring the "CI" check to block merges of failing PRs).

Enable it: repo → **Settings → Pages → Source: GitHub Actions** (one-time), then push.

## Live rebalance alerts (email + Telegram)

`alerts/check_signal.py` reuses the exact signal logic, pulls fresh prices from Yahoo, and
emails/Telegrams you **only when the target allocation changes**.

### Repository secrets — Settings → Secrets and variables → Actions

| Secret | Used by | What it is |
|---|---|---|
| `TELEGRAM_BOT_TOKEN` | alerts | Token from **@BotFather** |
| `TELEGRAM_CHAT_ID` | alerts | Your chat id |
| `SMTP_USER` | alerts + CI | Sending Gmail address |
| `SMTP_PASS` | alerts + CI | Gmail **App Password** (16 chars) |
| `ALERT_TO` | alerts (+ CI fallback) | Alert destination address |
| `CI_ADMIN_EMAIL` | CI | Where CI failure emails go (falls back to `ALERT_TO`) |
| `SMTP_HOST` / `SMTP_PORT` | *(optional)* | default `smtp.gmail.com` / `587` |

- **@BotFather** → `/newbot` → copy token; message the bot, then open
  `https://api.telegram.org/bot<TOKEN>/getUpdates` for your `chat.id`.
- Gmail **App Password**: enable 2-Step Verification → *Security → App passwords*.

When it runs: Friday 15:45 ET by default (`alerts/check_signal.py --force` to test;
*Actions → Strategy rebalance alerts → Run workflow*).

## Dashboard highlights

Swappable 30% anchor; weekly/monthly/daily/**signal-driven** rebalancing; next-open vs
~15-min-before-close execution; **taxable vs tax-advantaged** with holding-period short/long-term
capital-gains tax (default taxable — the after-tax hit on weekly leverage is large); whipsaw
filter; full risk/reward metrics; equity/drawdown/allocation/annual charts; saved-version
view/edit/save; and checkboxes to include/exclude versions and benchmarks in the comparison.

## Paper trading (Alpaca)

The **Paper trading** card runs the strategy's current target allocation on an **Alpaca paper
account**. Because a static page can't safely hold brokerage keys, execution goes through a tiny
**Cloudflare Worker** you deploy (keys live in the Worker, never in the page). See
`paper-worker/README.md` for the 5-minute setup: create an Alpaca paper account, `wrangler deploy`
the Worker with your keys as secrets, then paste the Worker URL + access token into the dashboard
and click **Rebalance**. The dashboard shows live paper equity, today's P&L, positions, and a
3-month equity curve. Market orders fill during market hours. (Only **Alpaca** is supported —
Schwab/Merrill/Robinhood/Chase have no usable paper-trading API.) Paper money only — not advice.

This works on the **hosted GitHub Pages site**; the in-app preview can't reach external services.

**Optional auto-rebalance:** `.github/workflows/paper-rebalance.yml` + `alerts/paper_rebalance.py`
compute the current target (same signal logic) and call the Worker on a schedule (default Friday,
during market hours). It's a no-op unless you add repo secrets **`PAPER_WORKER_URL`** and
**`PAPER_ACCESS_TOKEN`**. Rebalancing is idempotent (no orders if the account already matches).

## Data & proxies

Dividend-adjusted daily closes from Yahoo Finance. Anchor funds launched at different times
(JEPQ 2022, JEPI 2020, QYLD 2013, SCHD 2011; BIL & ADX predate 2010); before a fund's launch
its return is a **calibrated proxy** (R² ≈ 0.75–0.93), marked on the charts. Taxes use
first-in, first-out lots, yearly payment, no wash-sale rule — an approximation, **not tax advice**.

## Disclaimer

Educational backtesting tool. Past and simulated performance does not predict future results.
Leveraged/inverse ETFs carry severe decay and loss risk. **Not investment advice.**

## Notification health and safe delivery tests

Sign in and open **Notification health** under Live rebalance alerts. Each channel shows its latest recorded attempt, local time, and last success after a failure. The panel refreshes every five minutes while visible and on return to the tab. **Refresh delivery** checks immediately. Only an authenticated owner session can read the panel. The Cloudflare database stores delivery status and event identifiers without message bodies or recipient addresses.

**Send test notification** in Paper trading queues a test of both channels using the active Worker strategy and the latest repository price snapshot. In GitHub Actions, **Paper rebalance notifier** also offers **email-test** and **telegram-test**. These three test modes skip the production queues and never call a trading endpoint. **Scheduled** mode processes pending notifications. A failed channel or missing receipt fails the job. Successfully recorded channels are skipped on subsequent scheduled retries for that event.

**Provider accepted** means the provider acknowledged the message. **Inbox verified** requires finding the exact test Message-ID in the configured Gmail inbox when the sender is also the sole recipient. Neither confirms that a person read the message. A queue acknowledgement alone does not verify delivery.

For Gmail, store the full sender address in the GitHub Actions secret `SMTP_USER` and its Google app password in `SMTP_PASS`. Replace rejected credentials in GitHub Secrets and run **email-test**. Keep credentials out of source control. Deploy the additive tables in `owner/schema.sql` before updating the Worker.

## Check live alerts against paper trading

The current signal panel checks the connected Worker's active paper strategy against its enabled live alerts on connection, after configuration changes, when returning to the tab or reconnecting, and every five minutes while visible. **Check alerts** refreshes the comparison immediately. The detector only reads configuration. It never places orders or changes alert selections.

The dashboard flags a different strategy name, extra enabled strategies, or different parameters, including changes under the same name. An empty enabled list follows the Worker's active paper strategy by default. If the connection or configuration cannot be verified, the dashboard reports that separately. A match verifies configuration only. It does not test email or Telegram delivery.

## Private settings and passkey sign-in

On the hosted dashboard, set your preferences, including **Auto backup to public GitHub** if desired. Click **Create passkey**. If prompted, enter the existing Cloudflare Worker owner token in the password field under Paper Trading and click **Create passkey** again. Complete the device prompt and wait for **Settings saved**. Do this before clearing site data. Keep the owner token in a password manager for enrollment on a replacement device.

After a cleanup, use **Sign in with passkey**. An eight-hour session connects to the configured Worker. Cloudflare restores control values, theme, chart and scale, comparison, default and editing selections, alerts, paper strategy selection and automatic backup preference. Restoring these choices does not submit orders or write the trading configuration. **Sign out everywhere** revokes all dashboard sessions. It leaves passkeys and local settings intact.

Changes save automatically while signed in. If two devices change preferences, **Restore settings** uses the cloud copy. **Save settings** lets you explicitly replace it. Versions use the separate GitHub backup described below. Private settings exclude Worker credentials and GitHub secrets. Registration requires the existing owner token, which is removed from the saved connection on successful setup.

Deployment uses the Worker database binding `OWNER`, initialized with `owner/schema.sql`. Keep the exact GitHub Pages origin and Worker address in `owner/preferences.ts`. Run `node test/owner.mjs` after a build with Chrome installed for an isolated virtual passkey test. To revoke a lost passkey, remove its entry from the private database's passkeys table and revoke sessions. Register a replacement using the owner token.

## Restore saved versions after clearing browser data

On a new browser the dashboard loads the embedded seed immediately and checks GitHub for the latest saved versions. Local versions, including intentional deletions, take priority on later visits. **Restore from GitHub** asks before replacing them. Export first if you need both copies.

To enable automatic uploads, sign in and select **Auto backup to public GitHub** beside the saved versions. Names and strategy parameters are public, including previous revisions. The backup excludes the Worker token, trading credentials, unsaved controls and local preferences.

Saves, updates, imports and deletions queue the latest list. Wait for **Synced** before clearing site data. Pending edits retry when the dashboard reconnects or reopens. A conflict keeps your local list. Export it first, then restore the remote copy or deliberately replace it with **Back up now**. Backups do not change the Worker's active trading configuration.

The Worker checks the owner header and validates the snapshot before using its existing Actions dispatch permission. The strategy-backup workflow writes only `data/versions.json` with the expected file revision. A manual run with no input tests the authenticated path using the current list. The embedded fallback refreshes at the next dashboard build. Run `npm ci`, `npm test` and `npm run test:backup` to verify locally.

## Strategy review follow-up, 28 December 2026

### Phase 1. Paper execution and settings (1, 2, 4, 14)

Use a dedicated paper account. The planner may sell any supported fund outside the target. Unknown symbols, short positions, inconsistent balances, missing positions and unverified open orders stop execution. Any outstanding order blocks a new plan. The Worker does not cancel it. A confirmed submission can still be pending.

#### Automatic recovery for new paper rebalances

The Worker stores the session reservation and original plan in one D1 transaction. Every order has a deterministic client order ID. Recovery uses a database lease and records intent before submission. If the response is lost, the Worker looks up the order by ID. An unresolved submission never gets blindly repeated.

After all sales fill, recovery checks account quantities against recorded fills and recalculates outstanding purchases at current values, capped at available cash. Partial purchases are monitored. The Worker keeps the original target and checks residual drift before reporting completion. A change to the active strategy, an unrelated order, a rejection or three unsuccessful broker checks stops recovery for review. Alert-only saves retain the execution revision. Once the market closes, the Worker may reconcile recorded fills but cannot submit new orders for that session. Check the broker before making corrections. Older log entries without a saved plan cannot initiate purchases.

Weekday triggers check active plans every five minutes from 13:00 through 20:55 UTC and at 21:15 and 21:45 UTC. The additional morning checks only advance existing reservations. Recovery runs independently of browser sessions. The dashboard refreshes the tracker every minute when visible and connected. Dashboard reads and previews cannot resume a plan. Status changes enter the email and Telegram queue with separate delivery receipts.

Run `node --test test/recovery.test.mjs` for the isolated broker, concurrency and browser scenarios.

Apply `owner/schema.sql` before deploying the Worker. The first configuration read can seed D1 from the previous Worker key. D1 then owns the active strategy and alert list. After a revision conflict, reload and review before saving. Manual execution requires an open market, the latest completed session and the verified Worker target. A manual batch consumes the same session reservation as the schedule.

### Follow-up to the recovery review of 7bd8fa2

1. **Execution (1–4).** Reprice unsent sales from reconciled positions. Recheck the band before the first submission. Verify the projected residual after cash-limited purchases. New sales outside the reserved plan require review. Both regular schedules defer to existing session records. Read-only checks after close distinguish verified completion from unfinished plans.
2. **Signal validity and configuration (5–6).** Reject incomplete indicator histories and nonfinite inputs. Completed-close calculations try the dataset fallback when the first source fails. Intraday execution requires a valid current quote. Settings saves use optimistic revisions, while pending orders track the active strategy revision separately.
3. **Dashboard (7–9).** Changes in fill quantities or execution status refresh the timestamped account panel, drift and overlay. The lookup preserves untouched fractions. Both whipsaw protection and the volatility safety switch can assign TLT.
4. **Model (10 and opening prices).** Protection counters count each session's closing signal even when there is no trade. Next-open simulations apply the anchor's overnight return before rebalancing and its intraday return afterward. The dataset includes Yahoo Finance open-to-close price ratios for 18,407 non-proxy observations through 24 December 2026. Refresh updates these alongside prices. The chart discloses sessions without opening data that use close-to-close returns.

The regression fixtures in `test/recovery.test.mjs`, `test/review.test.mjs` and `test/test_refresh.py` exercise these cases with isolated services. No rescheduling or live test order is required.

### Phase 2. Signals and charts (3, 5–9)

The banner compares consecutive closing targets. Alerts compare with the last recorded target. Trading compares holdings with the target using the sum of absolute weight differences. Moving five percentage points between funds counts as ten. Charts keep all sessions, mark the proxy boundary only inside the window and benchmark TQQQ against QQQ. Comparisons share capital, effective dates, account type and tax rates. Strategy taxes reflect realized results and modeled income. Benchmark taxes assume liquidation. Through latest session changes the displayed period while retaining saved end dates. Paper comparisons end at the last common date.

### Phase 3. Timing and accounting (10, 11)

Final-close simulations approximate the earlier live decision. Daily bars cannot reproduce provisional prices. The Worker checks both TQQQ and VIX timestamps. Routed income uses the same opening anchor balance for the debit and credit.

### Phase 4. Refresh and failure handling (12, 13)

Refresh reconciles the last 41 stored sessions plus new dates, validates required prices and records the checked interval in metadata. Earlier history is outside this check. An invalid window clears results and disables report exports and manual execution.

Run `node --test test/review.test.mjs`, `node test/owner.mjs` and `python -m unittest discover -s test -p "test_*.py"` alongside the standard tests. Browser tests require Chrome. They intercept requests and use simulated services. No test needs a broker key.
