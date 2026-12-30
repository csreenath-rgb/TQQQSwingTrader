# Daily comparison

The shadow Worker has a separate D1 database and no broker bindings. Its scheduled handler is the only application writer. Public GET /history returns simulated history and health. GET /verify checks the latest close against market data. Neither endpoint receives account data.

## Six portfolios

The three original candidates retain their configurations and history. Their Bear counterparts inherit the same settings with the 200-session QQQ filter enabled. The final observation is the completed five-minute bar at the decision cutoff, aligned with 199 prior adjusted closes. At or above the average the hedge goes to BIL. Below it the regular strategy applies. Dynamic 70/30 uses the corrected BIL calculation and the same 5% band as the original dynamic candidate.

The bear-only supplement in bear-history.json was reconstructed from public price bars through December 29, 2026, including the separate replay period. The original three accounts matched exactly on each date. It supplies missing accounts and signals on those legacy dates only. From December 30 all six are recorded together. Original database records remain immutable. The dashboard requests /history?series=6&after= for pagination. Older three-series tabs retain their prior response shape. Daily verification checks all six and QQQ.

## Operation

- Frozen comparison versions start with $100,000 each on 2026-12-29. December 22–28 is a separate four-session validation replay. Keep historical and forward balances separate.
- The exchange calendar sets session cutoffs including early closes. Refresh calendar.json with generate_calendar.py before 2036. Weekday checks run every five minutes during the configured UTC window.
- Use the observed Yahoo Finance five-minute bar ending 15 minutes before close for decisions, the following completed bar for simulated fills, and daily closing prices after a one-hour delay for valuation. Fractional shares and five basis points of trading costs are modeled. These prices do not establish actual execution quality.
- Each session and stage has a unique key. Missing prices hold up subsequent stages. Inspect status, last and expected in /history. Allow automatic retries. If historical bars expire, investigate and restore verified data before resuming. Never rerun the initial replay import against existing history.
- The dashboard reads the feed every five minutes when visible. Sign in through the existing account panel to add Alpaca equity from memory. All selected dates must have positive account equity. With Alpaca present the shared baseline is the first selected close. Cash transfers affect performance. Without Alpaca, intervals starting at inception include initial cash.
- Sharpe and Sortino use a 4.3% annual hurdle and require 30 returns. Rankings start at 60 and Calmar at 252. No ranking activates a strategy.

## Verification and release

Run npm ci, node build.js, npx tsc -p shadow and node --test test/shadow.test.mjs from the repository root. REPLAY_SHADOW=1 enables additional replay checks. Deploy from shadow with npx wrangler@4 deploy after checking the isolated database binding and applying schema.sql for a new database. Check /history for a recent scheduled heartbeat and /verify after a close. Check both dashboard modes and verify the account series disappears when disconnected.
