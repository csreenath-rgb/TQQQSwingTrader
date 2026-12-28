import copy
import unittest
from scripts.update_data import reconcile


class Refresh(unittest.TestCase):
    def setUp(self):
        self.d = dict(dates=["a","c"], meta={}, anchors={"jepq":[10,10]})
        for key in "tqqq sqqq tlt jepq vix qqq tqqq_open sqqq_open tlt_open tqqq_high tqqq_low tqqq_close".split():
            self.d[key] = [10,10]
        self.s = {k:dict(a=5,b=6,c=7,d=8) for k in ("high","low","open","close","adj")}

    def run_refresh(self):
        reconcile(self.d,self.s,self.s,self.s,self.s,self.s,{"jepq":self.s})

    def test_backfills_and_revises(self):
        self.run_refresh()
        self.assertEqual(self.d["dates"],list("abcd"))
        self.assertEqual(self.d["tqqq_open"],[10,12,14,16])
        self.assertEqual(self.d["anchors"]["jepq"],self.d["jepq"])
        self.assertEqual(self.d["vix"],[5,6,7,8])

    def test_anchor_open_ratios(self):
        anchor=copy.deepcopy(self.s)
        anchor["open"]["b"]=3
        reconcile(self.d,self.s,self.s,self.s,self.s,self.s,{"jepq":anchor})
        self.assertEqual(self.d["anchorOpenRatio"]["jepq"]["b"],0.5)
        original=copy.deepcopy(self.d)
        del anchor["open"]["b"]
        with self.assertRaises(ValueError):
            reconcile(self.d,self.s,self.s,self.s,self.s,self.s,{"jepq":anchor})
        self.assertEqual(original,self.d)

    def test_bad_rows_do_not_mutate(self):
        original=copy.deepcopy(self.d)
        for invalid in [0,None,float("nan"),9]:
            self.s["open"]["c"]=invalid
            with self.assertRaises(ValueError):
                self.run_refresh()
            self.assertEqual(original,self.d)
