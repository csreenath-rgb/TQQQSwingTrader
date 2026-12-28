"""Independent exchange calendar for completed daily bars, including early closes."""
import datetime as dt


def completed_sessions(start, now=None):
    import exchange_calendars as xc
    now = now or dt.datetime.now(dt.timezone.utc)
    calendar = xc.get_calendar("XNYS")
    return [s.date().isoformat() for s in calendar.sessions_in_range(start, now.date().isoformat())
            if calendar.session_close(s) <= now]


def require_sessions(actual, expected):
    if actual != expected or not expected:
        missing = sorted(set(expected) - set(actual))
        extra = sorted(set(actual) - set(expected))
        raise ValueError(f"Market sessions differ. Missing {missing}, unexpected {extra}")
