"""Refresh before 2035, or when the exchange announces an exceptional closure."""
import json
from pathlib import Path
import exchange_calendars as xc
cal = xc.get_calendar("XNYS", start="2025-01-01", end="2035-12-31")
days = {day.date().isoformat(): int(cal.session_close(day).timestamp()) for day in cal.sessions}
Path(__file__).with_name("calendar.json").write_text(json.dumps(days, indent=1)+"\n")
