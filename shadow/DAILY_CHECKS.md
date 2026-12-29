# Daily portfolio verification

The verify-close.yml schedule replaces the one-time launch workflow. At 22:30 UTC Monday through Friday it selects the New York session from calendar.json. Closed dates skip. Refresh the calendar before 2036. On Windows install tzdata for Python zoneinfo tests. Ubuntu uses system time zones.

Scheduled checks verify continuous history since launch, scheduler health, closing balances, QQQ arithmetic, Worker market replay and the published chart. The first forward session also checks initial funding. The public comparison excludes private Alpaca history. No broker credentials are provided.

The browser check retries twice five minutes apart. Scheduled failures including setup errors trigger a separate job with notification secrets only. Inspect both receipts and the linked job log. Successful runs stay quiet. Manual dispatch checks the latest settled close silently. No in-workflow alert is possible if GitHub never starts the workflow or notification runner.

Run python -m unittest discover -s test -p test_close_watch.py for mocked delivery and calendar cases. Run node shadow/check-close.mts YYYY-MM-DD with the latest settled trading date to check the public deployment.
