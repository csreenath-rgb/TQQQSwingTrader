#!/usr/bin/env python3
"""
Reconcile recent Yahoo Finance bars to data/strategy_data.json so the static dashboard always shows
current data. The historical (proxy-spliced) portion is kept intact; only real recent bars are
refreshed (all funds exist now, so no proxy is needed). New bars are scaled to the existing
dividend-adjustment basis at the last common date so returns stay continuous. Uses exchange-calendars for completed sessions.
Run daily after close via .github/workflows/refresh-data.yml.
"""
import math, os, sys, json, time, urllib.request
import datetime as dt
HERE = os.path.dirname(os.path.abspath(__file__))
DATA = os.environ.get("DATA_FILE") or os.path.join(HERE, "..", "data", "strategy_data.json")
DAYS = int(os.environ.get("REFRESH_DAYS") or "160")  # fetch window in days; raise it for a one-time gap catch-up

def yahoo(ticker, ohlc=False, days=DAYS):
    now = int(time.time())
    url = (f"https://query1.finance.yahoo.com/v8/finance/chart/{ticker}"
           f"?period1={now-days*86400}&period2={now}&interval=1d&events=div")
    req = urllib.request.Request(url, headers={"User-Agent": "Mozilla/5.0"})
    with urllib.request.urlopen(req, timeout=45) as r:
        j = json.load(r)
    res = j["chart"]["result"][0]; ts = res["timestamp"]; q = res["indicators"]["quote"][0]
    adj = q["close"] if ticker=="^VIX" else res["indicators"]["adjclose"][0]["adjclose"]
    def m(a): return {dt.datetime.utcfromtimestamp(t).strftime("%Y-%m-%d"): a[i]
                      for i, t in enumerate(ts) if i < len(a) and a[i] is not None}
    out = {"adj": m(adj)}
    if ohlc: out["high"] = m(q["high"]); out["low"] = m(q["low"]); out["close"] = m(q["close"]); out["open"] = m(q["open"])
    return out

def main():
    d = json.load(open(DATA)); last = d["dates"][-1]
    T = yahoo("TQQQ", ohlc=True); V = yahoo("^VIX")
    SQ = yahoo("SQQQ", ohlc=True); TL = yahoo("TLT", ohlc=True); QQ = yahoo("QQQ")
    anc = {"jepq": "JEPQ", "jepi": "JEPI", "qyld": "QYLD", "schd": "SCHD", "bil": "BIL", "adx": "ADX"}
    ANC = {k: yahoo(t, ohlc=True) for k, t in anc.items()}
    if __package__:
        from .market_sessions import completed_sessions
    else:
        from market_sessions import completed_sessions
    reconcile(d,T,V,SQ,TL,QQ,ANC,completed_sessions(d["dates"][max(0,len(d["dates"])-41)]))
    json.dump(d, open(DATA,"w"), separators=(",",":"))
    write_tail(d)
    print("Reconciled", d["meta"]["quality"])


def reconcile(d, T, V, SQ, TL, QQ, ANC, expected=None):
    dates = d["dates"]
    if dates != sorted(set(dates)) or len(dates)<2:
        raise ValueError("Invalid stored calendar")
    cut = max(0, len(dates)-41)
    ref = dates[cut]
    sessions = sorted(set(dates[cut:]) | {x for s in (T, QQ, SQ, TL) for x in s["adj"] if x>=ref})
    if expected is not None:
        if __package__:
            from .market_sessions import require_sessions
        else:
            from market_sessions import require_sessions
        require_sessions(sessions,expected)
    def value(series, x):
        v = series.get(x)
        if not isinstance(v,(float,int)) or not math.isfinite(v) or v<=0:
            raise ValueError("Missing or invalid bar on "+x)
        return v
    def replace(arr, series, ratio=None):
        if len(arr)!=len(dates):
            raise ValueError("Unequal series lengths")
        scale = arr[cut]/value(series,ref) if ratio is None else ratio
        return arr[:cut]+[round(value(series,x)*scale, 6) for x in sessions]
    updates = {}
    for name,s in (("tqqq",T),("sqqq",SQ),("tlt",TL),("qqq",QQ),("vix",V)):
        updates[name]=replace(d[name],s["adj"],1 if name=="vix" else None)
        if name in ("tqqq","sqqq","tlt"):
            key=name+"_open"
            if len(d[key])!=len(dates):
                raise ValueError("Unequal open series")
            updates[key]=d[key][:cut]+[round(updates[name][cut+i]*value(s["open"],x)/value(s["close"],x),6)
                                        for i,x in enumerate(sessions)]
    ratio=d["tqqq_close"][cut]/value(T["close"],ref)
    for key in ("high","low","close"):
        updates["tqqq_"+key]=replace(d["tqqq_"+key],T[key],ratio)
    for x in sessions:
        if not T["low"][x]<=T["close"][x]<=T["high"][x] or not T["low"][x]<=T["open"][x]<=T["high"][x]:
            raise ValueError("Invalid TQQQ range on "+x)
    anchors={k:replace(arr,ANC[k]["adj"]) for k,arr in d["anchors"].items()}
    # Open/close ratios are independent of the dataset's adjustment scale.
    ratios={}
    for k in anchors:
        old=d.get("anchorOpenRatio",{}).get(k,{})
        ratios[k]={x:r for x,r in old.items() if x<ref}
        for x in sessions:
            ratios[k][x]=value(ANC[k]["open"],x)/value(ANC[k]["close"],x)
    updates["jepq"]=anchors["jepq"][:]
    for arr in [*updates.values(),*anchors.values()]:
        if not all(math.isfinite(x) and x>0 for x in arr):
            raise ValueError("Invalid price")
    d.update(updates,anchors=anchors,anchorOpenRatio=ratios,dates=dates[:cut]+sessions)
    d["meta"].update(end=sessions[-1],n=len(d["dates"]),fetched=dt.date.today().isoformat(),
                     quality={"from":ref,"through":sessions[-1],"synthetic":0})

def write_tail(d, rows=620):
    """Compact recent-history file the Cloudflare Worker uses as a fallback signal source (small = cheap to parse)."""
    keys = ("dates", "tqqq", "tqqq_high", "tqqq_low", "tqqq_close", "vix", "qqq")
    tail = {k: d[k][-rows:] for k in keys}
    tail["end"] = d["dates"][-1]
    json.dump(tail, open(os.path.join(os.path.dirname(DATA), "signal_tail.json"), "w"), separators=(",", ":"))

if __name__ == "__main__":
    main()
