"""Private GET-only checks. Never print account data or provider errors."""
import datetime as dt
import json
import math
import os
import sys
import urllib.request
from zoneinfo import ZoneInfo

HOST = "https://tqqq-paper-trader.csreenath-rgb.workers.dev"


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args):
        return None


def read(path):
    if path not in ("/account", "/runs") or os.environ["PAPER_WORKER_URL"].strip().rstrip("/") != HOST:
        raise ValueError()
    token = os.environ["PAPER_ACCESS_TOKEN"]
    if not token:
        raise ValueError()
    request = urllib.request.Request(HOST + path, method="GET",
                                     headers={"x-access-token": token, "Accept": "application/json",
                                              "User-Agent": "Mozilla/5.0 (compatible; PortfolioReconciliation/1.0)"})
    with urllib.request.build_opener(NoRedirect()).open(request, timeout=40) as response:
        return json.load(response)


def number(x):
    if type(x) not in (int, float) or not math.isfinite(x):
        raise ValueError()
    return x


def reconcile(account, log, day, live=False):
    issues = []
    equity = number(account["equity"])
    if equity <= 0 or account["status"] != "ACTIVE":
        return ["inactive account or invalid equity"]
    held = {}
    for p in account["positions"]:
        sym = p["symbol"]
        value = number(p["market_value"])
        if sym in held or number(p["qty"]) <= 0 or number(p["price"]) <= 0:
            issues.append("duplicate, short or invalid position")
        if abs(value - p["qty"] * p["price"]) > max(1, abs(value)*0.0001):
            issues.append("quantity and price mismatch")
        held[sym] = value/equity
    if abs(number(account["cash"]) + sum(held.values())*equity - equity) > max(1, equity*0.0001):
        issues.append("cash plus holdings differs from equity")
    history = account["history"]
    zone = ZoneInfo("America/New_York")
    closes = [v for t, v in zip(history["timestamp"], history["equity"], strict=True)
              if dt.datetime.fromtimestamp(number(t), zone).date().isoformat() == day]
    if len(closes) != 1 or number(closes[0]) <= 0:
        issues.append("missing or duplicated closing history")
    elif not live and abs(closes[0]-equity) > max(1, equity*0.001):
        issues.append("closing history and account equity differ by over 0.10% or $1 floor")
    records = [r for r in log["runs"] if r.get("session") == day and not r.get("dry")]
    latest = log.get("recovery")
    if latest and latest.get("session") == day and not latest.get("dry"):
        records.insert(0, latest)
    if not records:
        issues.append("missing paper run")
        return issues
    run = max(records, key=lambda r: r.get("updated") or r["id"])
    if run["status"] == "skipped-cadence":
        return issues
    if run["status"] not in ("filled", "balanced", "skipped-band") or run.get("active"):
        issues.append("paper run unresolved or failed")
    target = {}
    for item in run.get("targets") or []:
        symbol = item["symbol"]
        weight = number(item["weight"])
        if symbol in target or not 0 <= weight <= 1:
            return issues + ["invalid target weights"]
        target[symbol] = weight
    if abs(sum(target.values())-1) > 1e-6:
        issues.append("missing or incomplete paper targets")
    elif not live:
        drift = sum(abs(held.get(k, 0)-target.get(k, 0)) for k in held.keys() | target.keys())
        if drift > max(0.02, number(run.get("band", 0))) + 1e-7:
            issues.append("holdings outside paper target tolerance")
    return issues


def main():
    day = os.environ["SESSION"]
    manual = os.environ["GITHUB_EVENT_NAME"] == "workflow_dispatch"
    issue = "account read failed"
    try:
        account = read("/account")
        issue = "run history read failed"
        log = read("/runs")
        issue = "incomplete account or run data"
        today = dt.datetime.now(ZoneInfo("America/New_York")).date().isoformat()
        live = manual and day != today
        if live:
            print("Prior session rehearsal. Current holdings and equity are not compared to yesterday's close.")
        issue = ", ".join(dict.fromkeys(reconcile(account, log, day, live)))
    except urllib.error.HTTPError as error:
        issue += f" (HTTP {error.code})"
    except Exception as error:
        issue += " (" + type(error).__name__ + ")"
    if issue:
        with open(os.environ["GITHUB_OUTPUT"], "a") as out:
            print("issue=Alpaca " + issue, file=out)
        print("Alpaca", issue)
        return 1
    print("Alpaca account, history and paper record checks passed")
    return 0


if __name__ == "__main__":
    sys.exit(main())
