import os
import sys
import unittest
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "alerts"))
import reconcile_account as check
from close_watch import failures


class AccountTest(unittest.TestCase):
    def setUp(self):
        self.day = "2026-12-29"
        self.account = dict(equity=1000, cash=0, status="ACTIVE",
                            positions=[dict(symbol="TQQQ", qty=10, price=100, market_value=1000)],
                            history=dict(timestamp=[1798578000], equity=[1000]))
        self.run = dict(id="1", session=self.day, status="filled", band=.05,
                        targets=[dict(symbol="TQQQ", weight=1)])
        self.log = dict(runs=[self.run])

    def evaluate(self, live=False):
        return check.reconcile(self.account, self.log, self.day, live)

    def test_holdings_and_history(self):
        self.assertEqual(self.evaluate(), [])
        self.account["cash"] = 10
        self.account["positions"][0]["qty"] = 12
        self.account["history"]["equity"] = [500]
        self.assertEqual(len(self.evaluate()), 3)
        self.account["history"]["timestamp"] = [1798491600]
        self.assertIn("missing or duplicated closing history", self.evaluate())

    def test_drift_and_recovery(self):
        self.run["targets"] = [dict(symbol="TQQQ", weight=.98), dict(symbol="BIL", weight=.02)]
        self.assertEqual(self.evaluate(), [])
        self.run["band"] = .01
        self.assertIn("holdings outside paper target tolerance", self.evaluate())
        self.assertEqual(self.evaluate(True), [])
        self.run["status"] = "review"
        self.assertIn("paper run unresolved or failed", self.evaluate())
        self.run["dry"] = True
        self.assertEqual(self.evaluate(), ["missing paper run"])

    def test_alert_selection(self):
        env = dict(PUBLIC_RESULT="success", ACCOUNT_RESULT="failure",
                   ACCOUNT_ISSUE="Alpaca balance mismatch", STAGE="chart")
        self.assertEqual(failures(env), "Alpaca balance mismatch")
        env["PUBLIC_RESULT"] = "failure"
        self.assertEqual(failures(env), "chart / Alpaca balance mismatch")
        env["ACCOUNT_RESULT"] = "success"
        self.assertEqual(failures(env), "chart")

    @patch.dict(os.environ, PAPER_WORKER_URL=check.HOST, PAPER_ACCESS_TOKEN="dummy")
    @patch.object(check.urllib.request, "build_opener")
    def test_no_writes(self, opener):
        opener.return_value.open.return_value.__enter__.return_value.read.return_value = b"{}"
        for path in ["/account", "/runs"]:
            check.read(path)
            req = opener.return_value.open.call_args.args[0]
            self.assertEqual((req.get_method(), req.full_url, req.data), ("GET", check.HOST+path, None))
        with self.assertRaises(ValueError):
            check.read("/rebalance")
        os.environ["PAPER_WORKER_URL"] = "https://example.org"
        with self.assertRaises(ValueError):
            check.read("/account")
        self.assertEqual(opener.return_value.open.call_count, 2)
        self.assertIsNone(check.NoRedirect().redirect_request(None))
