"""Session selection and independent failure notifications. No broker access."""
import datetime as dt
import json
import os
from pathlib import Path
import sys
from zoneinfo import ZoneInfo
from check_signal import email_receipt, telegram_receipt


def session(calendar, now, manual=False):
    today = now.astimezone(ZoneInfo("America/New_York")).date().isoformat()
    if today > max(calendar):
        raise ValueError("Exchange calendar expired")
    if manual:
        return max(d for d, end in calendar.items() if end + 3600 <= now.timestamp())
    if today not in calendar:
        return None
    if now.timestamp() < calendar[today] + 3600:
        raise ValueError("Scheduled before valuation")
    return today


def notify(date, stage, url):
    title = f"Portfolio verification failed — {date}"
    body = f"{title}\nCheck failed at {stage}. Review the run for details. No orders were requested by this check.\n{url}"
    ok = True
    for name, send in [("Telegram", lambda: telegram_receipt(body)),
                       ("Email", lambda: email_receipt(title, body))]:
        try:
            result = send()
        except Exception:
            result = "exception"
        print(name, result)
        ok &= result == "accepted"
    return ok


def failures(env):
    issues = []
    if env.get("PUBLIC_RESULT") != "success":
        issues.append(env.get("STAGE") or "public verification setup or timeout")
    if env.get("ACCOUNT_RESULT", "success") != "success":
        issues.append(env.get("ACCOUNT_ISSUE") or "Alpaca setup or timeout")
    return " / ".join(issues)


if __name__ == "__main__":
    if sys.argv[1:] == ["session"]:
        calendar = json.loads(Path("shadow/calendar.json").read_text())
        date = session(calendar, dt.datetime.now(dt.timezone.utc),
                       os.environ["GITHUB_EVENT_NAME"] == "workflow_dispatch")
        if date:
            with open(os.environ["GITHUB_OUTPUT"], "a") as out:
                print("date=" + date, file=out)
        else:
            print("Exchange closed. No verification due.")
    elif sys.argv[1:] == ["notify"]:
        url = f"https://github.com/{os.environ['GITHUB_REPOSITORY']}/actions/runs/{os.environ['GITHUB_RUN_ID']}"
        sys.exit(0 if notify(os.getenv("SESSION") or "session unavailable",
                             failures(os.environ), url) else 1)
    else:
        sys.exit(2)
