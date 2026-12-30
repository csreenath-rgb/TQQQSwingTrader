# Paper strategy controls

Selecting a strategy changes the local preference only. Save active strategy publishes a configuration change with revision checking, even when the exchange is closed. Confirmed on Worker identifies the last configuration received. Saving never sends an order request. It changes which strategy future scheduled checks evaluate.

The authenticated GET /market-session route reads the Alpaca clock and exchange calendar. An unavailable or stale clock disables manual orders. The dashboard rechecks market status on visibility changes, every minute, before confirmation and before submission. The Worker independently checks the current session, prior close, revision and targets. Refresh the hosted page if its latest data is behind.

Times are shown in India Standard Time. Near-close checks occur 20, 15 and 10 minutes before close, including early closes. Next-open checks occur at 13:00 and 13:15 UTC. An existing successful session blocks duplicate scheduled work. The next check is an estimate. Cadence, existing orders and the rebalance band can prevent trading. The pending indicator uses the active strategy timestamp and the non-preview execution log. A completed check may require no orders.

Run node --test test/market.test.mjs and node test/owner.mjs against a freshly built dashboard. Both use isolated mocks. Never submit live orders to validate the controls.
