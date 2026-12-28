import datetime as dt
import unittest
from scripts.market_sessions import completed_sessions, require_sessions


class CalendarTest(unittest.TestCase):
    def test_holiday_early_close_and_missing_session(self):
        def sessions(hour):
            return completed_sessions("2026-11-25", dt.datetime(2026, 11, 27, hour, tzinfo=dt.timezone.utc))
        self.assertEqual(sessions(17), ["2026-11-25"])
        self.assertEqual(sessions(19), ["2026-11-25", "2026-11-27"])
        with self.assertRaises(ValueError):
            require_sessions(sessions(17), sessions(19))
