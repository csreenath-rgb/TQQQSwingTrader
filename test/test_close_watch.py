import datetime as dt
import json
from pathlib import Path
import sys
import unittest
from unittest.mock import patch

root = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(root / "alerts"))
import close_watch as watch


class CloseWatch(unittest.TestCase):
    def test_sessions(self):
        cal = json.loads((root / "shadow/calendar.json").read_text())
        def due(s, manual=False):
            return watch.session(cal, dt.datetime.fromisoformat(s+"+00:00"), manual)
        self.assertIsNone(due("2026-12-25T22:30"))
        self.assertIsNone(due("2026-12-26T22:30"))
        self.assertEqual(due("2026-12-24T19:01"), "2026-12-24")
        self.assertEqual(due("2027-07-07T21:15"), "2027-07-07")
        self.assertEqual(due("2026-12-30T00:05"), "2026-12-29")
        self.assertEqual(due("2026-12-29T16:00", True), "2026-12-28")
        with self.assertRaises(ValueError):
            due("2036-01-05T22:30")

    @patch.object(watch, "email_receipt")
    @patch.object(watch, "telegram_receipt")
    def test_independent_receipts(self, telegram, email):
        telegram.side_effect = TimeoutError
        email.return_value = "accepted"
        self.assertFalse(watch.notify("date", "ledger", "url"))
        email.assert_called_once()
        telegram.side_effect = None
        telegram.return_value = "accepted"
        email.return_value = "rejected"
        self.assertFalse(watch.notify("date", "ledger", "url"))
        email.return_value = "accepted"
        self.assertTrue(watch.notify("date", "ledger", "url"))
