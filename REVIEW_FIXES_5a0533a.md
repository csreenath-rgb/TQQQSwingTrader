# December 29, 2026 — follow-up to review 5a0533a

1. Recovery compares known tickets against history and open orders before submitting siblings. A reported cancellation freezes execution. Inconsistent snapshots require reconciliation.
2. Non-preview alerts require the calendar close in New York time, including shortened sessions and forced runs. Dry previews cannot consume the checkpoint.
3. Next-open defensive BIL uses opening ratios. Missing opens assign the session move to overnight holders and display a fallback count. Historical TQQQ simulation constrains inferred fills to the recorded range. Fixed coefficients were calibrated on the bundled history to preserve the existing volatility, mean and correlation checks. These are estimates using end-of-day data, not observed intraday prices or independent performance validation.
4. Comparisons require positive distribution evidence and mark overlapping payments provisional. Fees and withholding remain in cash totals. The dashboard and Python alerts require a positive transfer for the volatility safety label.

Regression coverage includes canceled and missing orders, forced early alerts, holiday closes, overnight entry and exit gaps, all 15 paths, zero hedges, fees and overlapping credits. Local engine, interface, planner, parity, Python, TypeScript, browser, recovery and owner tests passed after corrections. Use GitHub Actions for the deployment record. No broker submissions or live alert tests are part of release verification.
