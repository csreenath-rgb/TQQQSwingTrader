# Daily paper account reconciliation

GitHub Actions runs the account job in verify-close.yml alongside the public check at 22:30 UTC on trading days. It reads only GET /account and GET /runs from the pinned paper Worker with the existing Worker token. That token has broader authority. Never expose it to the browser job, checkout or notification steps. No Alpaca credentials are copied. Redirects are refused.

Checks cover account status, cash plus position value, quantity times price, matching daily history and latest paper execution status. Position and equity arithmetic tolerate the larger of $1 and 0.01%. Closing history tolerates the larger of $1 and 0.10%. Drift is the sum of absolute weight differences against the recorded paper target, with a threshold of the larger of its band and two percentage points. Scheduled cadence skips omit the target test. Market moves, transfers and after-hours repricing can cause flags that warrant review. This is a snapshot check, not a transaction ledger audit.

After two five-minute retries, scheduled failures are combined with any public failure for email and Telegram. Only fixed categories leave the job. Manual runs are silent and omit closing comparisons when checking a prior session with today's live account. Test using Python unittest discovery for test_account_check.py. Windows needs tzdata.
