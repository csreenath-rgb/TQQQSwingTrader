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
    traded = r.get("status") == "traded"
    lines = [("PAPER REBALANCE EXECUTED" if traded else "PAPER AUTO-REBALANCE ERROR") + " - " + str(r.get("strategy", "?")),
             "Session : " + str(r.get("session")) + (f" (signal from {r['signalDate']} close, filled at the open)" if r.get("signalDate") else ""),
             "Run     : " + str(r.get("trigger", "")) + " at " + str(r.get("id", ""))]
    if r.get("targets"): lines.append("Target  : " + ", ".join(f"{t['symbol']} {round(t['weight']*100)}%" for t in r["targets"]))
    if r.get("equity"): lines.append("Equity  : $" + format(int(r["equity"]), ","))
    for x in r.get("results") or []:
        amt = ("$" + format(int(x["notional"]), ",")) if x.get("notional") else ""
        lines.append(f"  {x.get('symbol','')} {x.get('side') or x.get('action') or ''} {amt} - " + ("ok" if x.get("ok") else "FAILED: " + str(x.get("error", ""))))
    if r.get("error"): lines.append("Error   : " + str(r["error"]))
    lines += ["", "Alpaca paper account. Educational tool, not investment advice."]
    subject = ("[Paper] Rebalance executed - " if traded else "[Paper] Auto-rebalance ERROR - ") + str(r.get("strategy", "?")) + " (" + str(r.get("session")) + ")"
    return subject, "\n".join(lines)

def main():
    if not os.environ.get("PAPER_WORKER_URL"):
        print("PAPER_WORKER_URL not set - nothing to do."); return
    try:
        runs = call("/runs").get("runs", [])
    except urllib.error.HTTPError as e:
        print(f"Worker /runs failed: HTTP {e.code} {e.read().decode('utf-8','replace')[:300]}")
        if e.code == 404: print("  The Worker is still the old version - deploy it: cd paper-worker && npx wrangler deploy")
        sys.exit(1)
    except Exception as e:
        print("Worker unreachable:", e); sys.exit(1)

    todo = [r for r in runs if not r.get("notified") and not r.get("dry") and r.get("status") in ("traded", "error")]
    acked = []
    for r in reversed(todo):   # oldest first
        subject, body = describe(r)
        print(body, "\n")
        try:
            if not cs.send_email(subject, body): raise RuntimeError("email not sent")
            if not r.get("telegramSent"): cs.send_telegram(body)
            acked.append(r["id"])
        except Exception as e:
            print("[notify] failed (will retry next run):", e)
    if acked:
        call("/runs", {"ack": acked}); print(f"Notified {len(acked)} run(s).")
    else:
        print(f"No new trades or errors to report ({len(runs)} run(s) in the Worker log).")

    # Signal alerts (computed after the close by the Worker; Telegram already sent instantly if configured).
    try:
        alerts = call("/alerts").get("alerts", [])
    except Exception as e:
        alerts = []; print("Worker /alerts unavailable:", e)
    aacked = []
    for a in reversed([a for a in alerts if not a.get("notified")]):
        print(a.get("subject", ""), "\n", a.get("body", ""), "\n")
        try:
            if not cs.send_email(a.get("subject", "[Strategy] Alert"), a.get("body", "")): raise RuntimeError("email not sent")
            if not a.get("telegramSent"): cs.send_telegram(a.get("body", ""))
            aacked.append(a["id"])
        except Exception as e:
            print("[notify] alert email failed (will retry next run):", e)
    if aacked:
        call("/alerts", {"ack": aacked}); print(f"Emailed {len(aacked)} signal alert(s).")

    # Staleness alarm: the Worker logs every weekday it evaluates (trade, band/cadence skip, or error).
    sessions = sorted({r.get("session") for r in runs if not r.get("dry") and r.get("session")})
    today = dt.date.today()
    if today.weekday() < 5:
        last = dt.date.fromisoformat(sessions[-1]) if sessions else None
        if last is None:
            print("The Worker has no scheduled runs logged yet (normal right after deploying it).")
        elif (today - last).days > 4:
            msg = (f"PAPER AUTOMATION ALARM: the Worker has not logged a scheduled run since {last or 'ever'}. "
                   "Check the Cloudflare Worker cron triggers (paper-worker/wrangler.toml) and its logs.")
            print(msg)
            try: cs.send_email("[Paper] Automation has gone quiet", msg); cs.send_telegram(msg)
            except Exception as e: print("[alarm] notify failed:", e)

if __name__ == "__main__":
    main()
