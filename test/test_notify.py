import json
import os
import smtplib
import sys
import unittest
from pathlib import Path
from unittest.mock import patch
ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "alerts"))
import paper_rebalance as notify
import check_signal as cs


class DeliveryTest(unittest.TestCase):
    def test_allocation_precision(self):
        p = dict(rebalance="signal", rebalanceBand=10)
        for shift, expected in [(0.05, False), (0.05004, True), (0.04996, False)]:
            w = dict(tqqq=0.7-shift, sqqq=0.3+shift, jepq=0, tlt=0, bil=0)
            target, _, _, changed = cs.allocation_change(w, dict(tqqq=0.7, sqqq=0.3), p)
            self.assertEqual(target, w)
            self.assertEqual(changed, expected)

    def test_recovery_events_use_receipts(self):
        statuses = ["pending-sales", "pending-buys", "confirming", "filled", "review"]
        events = [dict(id=s, status=s, strategy="Example", telegramSent=s=="filled") for s in statuses]
        events.insert(0, dict(id="progress", status="pending-sales", progressOnly=True))
        def request(path, body=None):
            if path == "/runs": return {"runs":events}
            if path == "/alerts": return {"alerts":[]}
            self.assertEqual(path,"/notification-receipt")
            self.assertTrue(body["ok"])
            return {"ok":True}
        with patch.dict(os.environ,NOTIFY_MODE="scheduled"), patch.object(notify,"call",side_effect=request), \
                patch.object(cs,"email_receipt",return_value="accepted") as email, \
                patch.object(cs,"telegram_receipt",return_value="accepted") as telegram:
            notify.main()
            self.assertEqual(email.call_count,5)
            self.assertEqual(telegram.call_count,4)
            self.assertIn("FILLED",email.call_args_list[1].args[0])

    def test_queue_failures_independent(self):
        runs = [{"id":"run1","status":"error","telegramSent":True}]
        alerts = [{"id":"alert1","subject":"subject","body":"body","emailSent":True}]
        receipts = []
        def request(path, body=None):
            if path == "/runs": return {"runs":runs}
            if path == "/alerts": return {"alerts":alerts}
            self.assertEqual(path,"/notification-receipt")
            receipts.append(body)
            return {"ok":True}
        with patch.dict(os.environ,NOTIFY_MODE="scheduled"), patch.object(notify,"call",side_effect=request), \
                patch.object(cs,"email_receipt",return_value="authentication") as email, \
                patch.object(cs,"telegram_receipt",return_value="accepted") as telegram:
            with self.assertRaises(SystemExit):
                notify.main()
            email.assert_called_once()
            telegram.assert_called_once_with("body")
            self.assertEqual([x["ok"] for x in receipts],[False,True])

    def test_testmode_only_reads_config_and_records_results(self):
        config = {"activeStrategy":{"name":"test","params":json.loads((ROOT/"alerts/strategy_config.json").read_text())}}
        def request(path, body=None):
            self.assertIn(path,("/config","/notification-receipt"))
            return config if path=="/config" else {"ok":True}
        with patch.dict(os.environ,NOTIFY_MODE="test"), patch.object(notify,"call",side_effect=request), \
                patch.object(cs,"email_receipt",return_value="inbox") as email, \
                patch.object(cs,"telegram_receipt",return_value="accepted") as telegram:
            notify.main()
            self.assertIn("[TEST ONLY]",telegram.call_args.args[0])
            self.assertEqual(email.call_args.args[1],telegram.call_args.args[0])
            self.assertTrue(email.call_args.kwargs["verify"])

    def test_auth_and_partial_failure(self):
        with patch.dict(os.environ,{"SMTP_USER":"test@example.com","SMTP_PASS":"fake test","ALERT_TO":"test@example.com"},clear=True), \
                patch.object(smtplib,"SMTP_SSL") as client:
            server=client.return_value
            server.auth.side_effect=smtplib.SMTPAuthenticationError(535,b"rejected")
            self.assertEqual(cs.email_receipt("Test","Test"),"authentication")
            server.sendmail.assert_not_called()
            server.auth.side_effect=None
            server.sendmail.return_value={"one":(550,"refused")}
            self.assertEqual(cs.email_receipt("Test","Test"),"partial")
            server.sendmail.return_value={}
            self.assertEqual(cs.email_receipt("Test","Test"),"accepted")

    def test_failed_receipt_is_failure(self):
        with patch.object(notify,"call",return_value={}), patch.object(cs,"telegram_receipt",return_value="accepted"):
            self.assertFalse(notify.deliver({"id":"run"},"Test","Test",("telegram",)))

    def test_manual_failure(self):
        with patch.object(cs,"send_email",return_value=True),patch.object(cs,"send_telegram",return_value=False):
            with self.assertRaises(RuntimeError): cs.deliver_manual("Test","Test")
