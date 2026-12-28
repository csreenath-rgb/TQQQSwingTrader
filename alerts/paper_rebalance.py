#!/usr/bin/env python3
"""
Notifier for the paper auto-rebalance. TRADING NOW HAPPENS IN THE CLOUDFLARE WORKER (cron, pre-market, fills at
the open) because GitHub's scheduler ran this job 10-13 hours late. This script places NO orders: it reads the
Worker's run log (/runs), emails (and Telegrams, if the Worker didn't already) each new trade or error, marks
them notified, and raises an alarm if the automation has gone quiet. Its own lateness therefore doesn't matter.

Env: PAPER_WORKER_URL, PAPER_ACCESS_TOKEN (+ the SMTP_* / TELEGRAM_* / ALERT_TO secrets used by check_signal.py)
"""
import os, sys, json, urllib.request, urllib.error
import datetime as dt
HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import check_signal as cs

UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/123.0.0.0 Safari/537.36"

def call(path, body=None):
    url = os.environ["PAPER_WORKER_URL"].rstrip("/") + path
    headers = {"Accept": "application/json", "User-Agent": UA, "content-type": "application/json"}
    tok = os.environ.get("PAPER_ACCESS_TOKEN")
    if tok: headers["x-access-token"] = tok
    req = urllib.request.Request(url, data=json.dumps(body).encode() if body is not None else None, headers=headers)
    with urllib.request.urlopen(req, timeout=60) as r:
        return json.load(r)

def describe(r):
    label = "PAPER REBALANCE " + str(r.get("status", "unknown")).upper()
    lines = [label + " - " + str(r.get("strategy", "?")),
             "Session : " + str(r.get("session")) + (f" (signal from {r['signalDate']})" if r.get("signalDate") else ""),
             "Run     : " + str(r.get("trigger", "")) + " at " + str(r.get("id", ""))]
    if r.get("targets"): lines.append("Target  : " + ", ".join(f"{t['symbol']} {round(t['weight']*100)}%" for t in r["targets"]))
    if r.get("equity"): lines.append("Equity  : $" + format(int(r["equity"]), ","))
    for x in r.get("results") or []:
        amt = ("$" + format(int(x["notional"]), ",")) if x.get("notional") else ""
        lines.append(f"  {x.get('symbol','')} {x.get('side') or x.get('action') or ''} {amt} - " + str(x.get("status") or ("submitted" if x.get("ok") else "failed")))
    if r.get("error"): lines.append("Error   : " + str(r["error"]))
    lines += ["", "Alpaca paper account. Educational tool, not investment advice."]
    subject = "[Paper] " + label + " - " + str(r.get("strategy", "?")) + " (" + str(r.get("session")) + ")"
    return subject, "\n".join(lines)

def deliver(event, subject, body, channels=("telegram", "email"), test=False):
    failed = False
    for channel in channels:
        if event.get(channel+"Sent"):
            continue
        try:
            detail = cs.telegram_receipt(body) if channel == "telegram" else cs.email_receipt(subject, body, verify=test)
        except Exception as exc:
            print(channel, "delivery exception", type(exc).__name__)
            detail = "connection"
        ok = detail in ("accepted", "inbox")
        print(channel, detail)
        try:
            receipt = call("/notification-receipt", {"id":event["id"], "channel":channel, "ok":ok, "detail":detail})
            if receipt.get("ok") is not True:
                raise RuntimeError("Missing receipt acknowledgment")
        except Exception as exc:
            print(channel, "receipt failed", type(exc).__name__)
            failed = True
        if not ok:
            failed = True
    return not failed


def test_only(mode):
    # No reads from the trading account, execution routes, pending queues or signal state.
    active = call("/config")["activeStrategy"]
    p = active["params"]
    date, tw, signals = cs.evaluate(p, *cs.fetch_data(os.path.join(HERE, "../data/signal_tail.json")))
    ref = "test-" + os.environ.get("GITHUB_RUN_ID", str(int(dt.datetime.now().timestamp())))
    subject = "[TEST ONLY] " + ref + " - " + active["name"]
    target = " | ".join(f"{label} {tw[key]*100:.2f}%" for key,label in
        (("tqqq","TQQQ"), ("sqqq","SQQQ"), ("tlt","TLT"), ("bil","BIL"), ("jepq",p["anchorKey"].upper())))
    body = (f"{subject}\nNotification check only. No orders.\nAs of {date} close\n"
            f"{tw['state']} | Hedge score {tw['h']:.2f}\n{target}\n{signals}")
    print("Notification-only test", ref, date)
    channels = {"test":("telegram","email"), "email-test":("email",), "telegram-test":("telegram",)}
    return deliver({"id":ref}, subject, body, channels[mode], test=True)


def main():
    mode = os.environ.get("NOTIFY_MODE", "scheduled")
    if mode != "scheduled":
        if not test_only(mode):
            raise SystemExit("Test delivery or receipt failed")
        return
    runs = call("/runs")["runs"]
    alerts = call("/alerts")["alerts"]
    failed = False
    for r in reversed(runs):
        if not r.get("progressOnly") and not r.get("notified") and not r.get("dry") and r.get("status") in ("traded","error","failed","review","partial","submitted","filled","pending-sales","pending-buys","confirming"):
            if not deliver(r, *describe(r)):
                failed = True
    for a in reversed(alerts):
        if not a.get("notified"):
            if not deliver(a, a["subject"], a["body"]):
                failed = True
    sessions = sorted({r["session"] for r in runs if not r.get("dry") and r.get("session")})
    today = dt.date.today()
    if today.weekday() < 5 and sessions and (today - dt.date.fromisoformat(sessions[-1])).days > 4:
        text = f"Paper automation has not logged a scheduled run since {sessions[-1]}. Check the Worker schedule."
        if not deliver({"id":"alarm-"+today.isoformat()}, "[Paper] Automation has gone quiet", text):
            failed = True
    if failed:
        raise SystemExit("Notification delivery incomplete. Check channel receipts.")


if __name__ == "__main__":
    main()
