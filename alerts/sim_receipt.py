import os
from unittest.mock import patch
import close_watch as watch
from reconcile_account import reconcile

day = "2026-12-29"
account = dict(status="ACTIVE", equity=1000, cash=0,
               positions=[dict(symbol="TQQQ", qty=10, price=100, market_value=1000)],
               history=dict(timestamp=[1798578000], equity=[1000]))
log = dict(runs=[dict(id="1", session=day, status="filled", targets=[dict(symbol="TQQQ", weight=1)])])
if reconcile(account, log, day):
    raise SystemExit("Baseline failed")
account["cash"] += 25
issues = reconcile(account, log, day)
if issues != ["cash plus holdings differs from equity"]:
    raise SystemExit("Unexpected discrepancy")
stage = watch.failures(dict(PUBLIC_RESULT="success", ACCOUNT_RESULT="failure",
                            ACCOUNT_ISSUE="Alpaca " + issues[0]))
if stage != "Alpaca cash plus holdings differs from equity":
    raise SystemExit("Routing failed")
print("Synthetic baseline passed. Simulated $25 cash mismatch detected and routed.")
if os.environ.get("SEND_TEST") != "yes":
    raise SystemExit(0)
url = "https://github.com/" + os.environ["GITHUB_REPOSITORY"] + "/actions/runs/" + os.environ["GITHUB_RUN_ID"]
title = "[TEST] Alpaca reconciliation - simulated $25 discrepancy"
body = f"{title}\n{stage}. Synthetic account only. No action needed. No trades requested.\n{url}"
email, telegram = watch.email_receipt, watch.telegram_receipt
def test_email(subject, text):
    if stage not in text:
        raise ValueError()
    result = email(title, body, verify=True)
    return "accepted" if result == "inbox" else "unconfirmed"
def test_telegram(text):
    if stage not in text:
        raise ValueError()
    return telegram(body)
with patch.object(watch, "email_receipt", test_email), patch.object(watch, "telegram_receipt", test_telegram):
    if not watch.notify(day, stage, url):
        raise SystemExit("Receipt missing")
