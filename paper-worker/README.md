# Paper trading worker (Alpaca)

A tiny Cloudflare Worker that lets the dashboard rebalance an **Alpaca paper** account.
Your Alpaca keys live in the Worker as secrets — they are never in the web page.

## Deploy (one time)

1. Create a free **Alpaca** account → Paper Trading → **generate API keys** (key + secret).
2. Install Wrangler and log in:
   ```
   npm install -g wrangler
   wrangler login
   ```
3. From this folder, set the secrets and deploy:
   ```
   cd paper-worker
   wrangler secret put ALPACA_KEY        # paste your Alpaca paper key
   wrangler secret put ALPACA_SECRET     # paste your Alpaca paper secret
   wrangler secret put ACCESS_TOKEN      # any random string you choose
   wrangler deploy
   ```
4. Copy the deployed URL (e.g. `https://tqqq-paper-trader.<you>.workers.dev`).
5. In the dashboard's **Paper trading** card, paste that URL and the same `ACCESS_TOKEN`,
   click **Save & connect**, then **Rebalance** to deploy the current target allocation.

## Endpoints
- `GET /account` → equity, cash, positions, 3-month equity history
- `POST /rebalance` `{ "targets": [{ "symbol": "TQQQ", "weight": 0.55 }, ...] }` → places market orders to match
- `GET /health`

Market orders fill during market hours; outside hours Alpaca rejects them (the dashboard shows the error). Paper money only — not investment advice.


## Scheduled auto-rebalance (Cloudflare Cron Triggers)

The Worker rebalances your paper account itself every weekday, following the **Active** strategy's execution
timing: *next session's open* strategies trade pre-market (13:00 UTC, retry 13:15; fills at the 9:30 ET open);
*same day* strategies trade ~15 minutes before the close using the live price (market orders fill immediately;
DST and half-days handled via Alpaca's clock). Same signal code as the backtest (`../src/engine.js`), market
days only, never on stale data, at most once per session. Deploy (no global install needed):

```
cd paper-worker
npx wrangler login        # first time on this PC
npx wrangler deploy
```

The Worker also sends the **signal alerts** every weekday after the close (21:30 UTC, retry 22:15 UTC) for the
strategies ticked under *Live rebalance alerts* — only when a target allocation changes.

Optional secrets (set from this folder; you're prompted for the value, which stays hidden):
- `npx wrangler secret put TELEGRAM_BOT_TOKEN` and `npx wrangler secret put TELEGRAM_CHAT_ID` — instant Telegram
  for trades, alerts and errors.
- `npx wrangler secret put GH_DISPATCH_TOKEN` — a GitHub fine-grained token (this repo only, *Actions: Read and
  write*) so the Worker starts the email notifier immediately instead of waiting for GitHub's schedule.

Check it any time with the dashboard's **Send test notification** and **Preview scheduled trade (dry run)**
buttons, the **Automated runs** table, or `npx wrangler tail` for live logs. The GitHub `paper-rebalance`
workflow now only emails trades, alerts and errors from the Worker's logs.

## (Superseded) GitHub-scheduled auto-rebalance

Instead of (or in addition to) the dashboard button, the repo includes
`.github/workflows/paper-rebalance.yml`, which runs `alerts/paper_rebalance.py` on a schedule
(default Friday during US market hours) to rebalance the paper account automatically. To enable it,
add two repo secrets: `PAPER_WORKER_URL` (your Worker URL) and `PAPER_ACCESS_TOKEN` (the same token).
Change the `cron` in that workflow for a different cadence. Without the secrets it just prints the
computed target and places no orders.
