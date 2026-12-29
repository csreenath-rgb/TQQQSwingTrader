#!/usr/bin/env python3
"""
Live rebalance-signal checker for the Leveraged Rotation Strategy.
Mirrors the dashboard engine (hedge score, VIX safety, oversold veto, and the
ADX/Efficiency-Ratio whipsaw->TLT filter) with a selectable 30% anchor fund.

Strategy input (multi-strategy):
  - $STRATEGIES_FILE or alerts/strategies.json = strategies picked/uploaded on the
    dashboard. Accepts an array of {name, params, alert?} OR {"strategies":[...]} OR
    the dashboard "Export all (.json)" shape {"versions":[...]}.
  - If that file is absent/empty, falls back to the single default strategy_config.json.
Sends email + Telegram per strategy, only when that strategy's target allocation
changes (state de-duplicated per strategy name). Stdlib only.

Secrets via env: TELEGRAM_BOT_TOKEN, TELEGRAM_CHAT_ID,
                 SMTP_HOST(default smtp.gmail.com), SMTP_PORT(587), SMTP_USER, SMTP_PASS, ALERT_TO
Usage: python check_signal.py [--force] [--dry-run] [--data file.json] [--at-index N]
"""
import os, sys, json, time, math, ssl, smtplib, hashlib, urllib.request, urllib.parse
import datetime as dt
from email.mime.text import MIMEText

HERE = os.path.dirname(os.path.abspath(__file__))
CONFIG = os.path.join(HERE, "strategy_config.json")
STATE = os.path.join(HERE, "state.json")

def yahoo(ticker, ohlc=False):
    now = int(time.time())
    url = (f"https://query1.finance.yahoo.com/v8/finance/chart/{ticker}"
           f"?period1=0&period2={now}&interval=1d&events=div")
    req = urllib.request.Request(url, headers={"User-Agent": "Mozilla/5.0"})
    with urllib.request.urlopen(req, timeout=45) as r:
        d = json.load(r)
    res = d["chart"]["result"][0]; ts = res["timestamp"]; q = res["indicators"]["quote"][0]
    adj = res["indicators"].get("adjclose", [{}])[0].get("adjclose") or q["close"]
    def bd(a): return {dt.datetime.utcfromtimestamp(t).strftime("%Y-%m-%d"): a[i] for i, t in enumerate(ts)}
    out = {"adj": bd(adj)}
    if ohlc:
        out["high"] = bd(q["high"]); out["low"] = bd(q["low"]); out["close"] = bd(q["close"])
    return out

def indicators(prices, sma_w, rsi_w, vol_w):
    n = len(prices); sma=[None]*n; rsi=[None]*n; vol=[None]*n
    run=0.0
    for i in range(n):
        run += prices[i]
        if i>=sma_w: run-=prices[i-sma_w]
        if i>=sma_w-1: sma[i]=run/sma_w
    ag=al=0.0
    for i in range(1,n):
        ch=prices[i]-prices[i-1]; g=max(ch,0); l=max(-ch,0)
        if i<=rsi_w:
            ag+=g; al+=l
            if i==rsi_w: ag/=rsi_w; al/=rsi_w; rsi[i]=100 if al==0 else 100-100/(1+ag/al)
        else:
            ag=(ag*(rsi_w-1)+g)/rsi_w; al=(al*(rsi_w-1)+l)/rsi_w
            rsi[i]=100 if al==0 else 100-100/(1+ag/al)
    ret=[0.0]*n
    for i in range(1,n): ret[i]=prices[i]/prices[i-1]-1
    for i in range(vol_w,n):
        w=ret[i-vol_w+1:i+1]; mu=sum(w)/len(w)
        vol[i]=(sum((x-mu)**2 for x in w)/len(w))**0.5*math.sqrt(252)*100
    return sma,rsi,vol

def compute_adx(high,low,close,period):
    n=len(high); adx=[None]*n
    if n<2*period+1: return adx
    tr=[0.0]*n; pDM=[0.0]*n; mDM=[0.0]*n
    for i in range(1,n):
        up=high[i]-high[i-1]; dn=low[i-1]-low[i]
        pDM[i]=up if (up>dn and up>0) else 0.0
        mDM[i]=dn if (dn>up and dn>0) else 0.0
        tr[i]=max(high[i]-low[i],abs(high[i]-close[i-1]),abs(low[i]-close[i-1]))
    atr=sum(tr[1:period+1]); pd=sum(pDM[1:period+1]); md=sum(mDM[1:period+1])
    dx=[None]*n
    def setdx(i):
        pDI=0 if atr==0 else 100*pd/atr; mDI=0 if atr==0 else 100*md/atr; s=pDI+mDI
        dx[i]=0 if s==0 else 100*abs(pDI-mDI)/s
    setdx(period)
    for i in range(period+1,n):
        atr=atr-atr/period+tr[i]; pd=pd-pd/period+pDM[i]; md=md-md/period+mDM[i]; setdx(i)
    s=sum(dx[period:2*period]); adx[2*period-1]=s/period
    for i in range(2*period,n): adx[i]=(adx[i-1]*(period-1)+dx[i])/period
    return adx

def compute_er(prices,period):
    n=len(prices); er=[None]*n
    for i in range(period,n):
        change=abs(prices[i]-prices[i-period])
        v=sum(abs(prices[k]-prices[k-1]) for k in range(i-period+1,i+1))
        er[i]=0 if v==0 else change/v
    return er

def lookup_sqqq(h,table):
    t=sorted(table,key=lambda r:r["h"])
    if h<=t[0]["h"]: return t[0]["f"]
    if h>=t[-1]["h"]: return t[-1]["f"]
    for i in range(1,len(t)):
        if h<=t[i]["h"]:
            a,b=t[i-1],t[i]; return a["f"]+(b["f"]-a["f"])*(h-a["h"])/(b["h"]-a["h"])
    return t[-1]["f"]

def whipsaw(adx,er,p):
    if not p.get("whipsaw"): return False
    aL=adx is not None and adx<p["adxThresh"]; eL=er is not None and er<p["erThresh"]
    det=p.get("whipsawDetector","both")
    return aL if det=="adx" else eL if det=="er" else (aL or eL) if det=="either" else (aL and eL)

def state_label(h):
    return "Bull Run" if h<=0.001 else "Weakness" if h<0.35 else "Bear Entry" if h<0.55 else "Full Crash" if h<0.85 else "Panic"

def trend_state(prices,sma,buffer):
    """Below-average flag; with a buffer it flips only when price is more than buffer% past the average."""
    out=[None]*len(prices); prev=None
    for i,(x,m) in enumerate(zip(prices,sma)):
        if m is None: continue
        if not buffer or prev is None: prev=x<m
        elif prev: prev=not x>m*(1+buffer/100)
        else: prev=x<m*(1-buffer/100)
        out[i]=prev
    return out

def target(price,sma,rsi,vol,vix,adx,er,p,below=None,bear=None):
    if below is None: below=sma is not None and price<sma
    trend=p["wTrend"] if below else 0
    volt=p["wVol"] if (vol is not None and vol>p["volThresh"]) else 0
    rt=0
    if rsi is not None:
        if rsi>p["rsiOverheat"]: rt=p["wRsiHot"]
        elif rsi<p["rsiOversold"]: rt=p["wRsiCold"]
    h=max(0.0,min(1.0,trend+volt+rt))
    vetoed=p.get("vetoRsiOversold") and rsi is not None and rsi<p["rsiOversold"]
    if vetoed: h=0.0
    eng=p["enginePct"]/100.0; sf=lookup_sqqq(h,p["lookup"])
    wT,wS,wJ,wTLT,wB=eng*(1-sf),eng*sf,1-eng,0.0,0.0
    whip=whipsaw(adx,er,p); safety=False; cash=False
    if whip: wTLT,wT,wS=eng,0.0,0.0
    elif p.get("bearShortOnly") and not bear:
        cash=wS>0
        if p.get("anchorKey")=="bil": wJ+=wS
        else: wB=wS
        wS=0.0
    else:
        safety=wS>0 and p.get("safetySwitch") and vix is not None and vix>p["vixThresh"]
        if safety: wTLT,wS=wS,0.0
    return dict(h=h,tqqq=wT,sqqq=wS,jepq=wJ,tlt=wTLT,bil=wB,rsi=rsi,vol=vol,vix=vix,adx=adx,er=er,
                price=price,sma=sma,vetoed=vetoed,safety=safety,whip=whip,cash=cash,below=below,state=state_label(h))

def pctw(w,alab):
    parts=[("TQQQ",w["tqqq"]),("SQQQ",w["sqqq"]),("TLT",w["tlt"]),("BIL",w.get("bil",0)),(alab,w["jepq"])]
    return " | ".join(f"{n} {round(v*100)}%" for n,v in parts if v>0.001)

def telegram_receipt(text):
    tok = os.environ.get("TELEGRAM_BOT_TOKEN")
    chat = os.environ.get("TELEGRAM_CHAT_ID", "").strip()
    if not tok or not chat:
        return "configuration"
    payload = urllib.parse.urlencode({"chat_id": chat, "text": text}).encode()
    try:
        with urllib.request.urlopen("https://api.telegram.org/bot"+tok+"/sendMessage", data=payload, timeout=30) as response:
            reply = json.load(response)
        message = reply["result"]
        if reply.get("ok") is not True or not message.get("message_id") or message.get("text") != text:
            return "rejected"
        if chat.lstrip("-").isdigit() and str(message["chat"]["id"]) != chat:
            return "rejected"
        print("Telegram confirmed message", message["message_id"])
        return "accepted"
    except urllib.error.HTTPError:
        return "rejected"
    except Exception:
        return "connection"


def inbox_match(user, password, message_id):
    import imaplib
    try:
        with imaplib.IMAP4_SSL("imap.gmail.com", timeout=20) as box:
            box.login(user, password)
            box.select("INBOX", readonly=True)
            for attempt in range(5):
                if attempt:
                    time.sleep(3)
                status, hits = box.search(None, "HEADER", "Message-ID", '"' + message_id + '"')
                if status == "OK" and hits[0]:
                    return True
    except Exception:
        print("Inbox confirmation unavailable")
    return False


def email_receipt(subject, body, verify=False):
    from email.utils import make_msgid
    host = os.environ.get("SMTP_HOST", "").strip() or "smtp.gmail.com"
    gmail = host.lower() == "smtp.gmail.com"
    port = int(os.environ.get("SMTP_PORT", "").strip() or (465 if gmail else 587))
    user = os.environ.get("SMTP_USER", "").strip()
    password = os.environ.get("SMTP_PASS", "")
    if gmail:
        password = "".join(password.split())
    recipients = [x.strip() for x in os.environ.get("ALERT_TO", "").split(",") if x.strip()]
    if not user or not password or not recipients:
        return "configuration"
    msg = MIMEText(body)
    msg["Subject"], msg["From"], msg["To"] = subject, user, ", ".join(recipients)
    msg["Message-ID"] = make_msgid(domain=user.split("@")[-1])
    context = ssl.create_default_context()
    server = None
    try:
        if port == 465:
            server = smtplib.SMTP_SSL(host, port, timeout=30, context=context)
        else:
            server = smtplib.SMTP(host, port, timeout=30)
            server.starttls(context=context)
        if gmail:
            # One TLS-protected login. Avoid masking a Gmail 535 with a second login attempt.
            server.ehlo()
            server.auth("PLAIN", lambda challenge=None: "\0"+user+"\0"+password)
        else:
            server.login(user, password)
        if server.sendmail(user, recipients, msg.as_string()):
            return "partial"
    except smtplib.SMTPAuthenticationError as exc:
        print("SMTP authentication rejected", exc.smtp_code)
        return "authentication"
    except (smtplib.SMTPRecipientsRefused, smtplib.SMTPResponseException):
        return "rejected"
    except Exception:
        return "connection"
    finally:
        if server:
            server.close()
    print("SMTP accepted all recipients")
    if verify and gmail and [x.lower() for x in recipients] == [user.lower()]:
        if inbox_match(user, password, msg["Message-ID"]):
            print("Recipient inbox exact Message-ID confirmed")
            return "inbox"
    return "accepted"


def send_email(subject, body):
    return email_receipt(subject, body) in ("accepted", "inbox")


def send_telegram(body):
    return telegram_receipt(body) == "accepted"


def deliver_manual(subject, body):
    email = send_email(subject, body)
    telegram = send_telegram(body)
    if not (email and telegram):
        raise RuntimeError(f"Delivery incomplete: email={email}, telegram={telegram}")

def fetch_worker_config():
    """Read dashboard-selected config from the Cloudflare Worker (KV). Optional; browser UA avoids Cloudflare bot block."""
    url = os.environ.get("PAPER_WORKER_URL"); tok = os.environ.get("PAPER_ACCESS_TOKEN")
    if not url: return {}
    headers = {"Accept": "application/json",
               "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/123.0.0.0 Safari/537.36"}
    if tok: headers["x-access-token"] = tok
    try:
        with urllib.request.urlopen(urllib.request.Request(url.rstrip("/") + "/config", headers=headers), timeout=30) as r:
            return json.load(r) or {}
    except Exception as e:
        print("[config] worker config unavailable, using files/default:", e); return {}

def config_sig(strategies):
    blob = json.dumps([[s.get("name"), s.get("params")] for s in strategies], sort_keys=True, default=str)
    return hashlib.md5(blob.encode()).hexdigest()

def load_strategies():
    """Strategy input: $STRATEGIES_FILE or alerts/strategies.json (dashboard selection/upload);
    falls back to the single default strategy_config.json when none is provided."""
    wc = fetch_worker_config()
    if wc.get("alertStrategies"):
        out = []
        for it in wc["alertStrategies"]:
            params = it.get("params", it)
            if it.get("alert") is False: continue
            if params.get("enginePct") is not None:
                out.append({"id":it.get("id"),"name": it.get("name", "Strategy"), "params": params})
        if out:
            print(f"[config] using {len(out)} strategy(ies) from the Worker")
            return out
    if wc.get("activeStrategy"):
        return [wc["activeStrategy"]]
    path = os.environ.get("STRATEGIES_FILE") or os.path.join(HERE, "strategies.json")
    if os.path.exists(path):
        try:
            raw = json.load(open(path))
            items = raw if isinstance(raw, list) else (raw.get("strategies") or raw.get("versions") or [])
            out = []
            for it in items:
                params = it.get("params", it)
                if it.get("alert") is False: continue
                if params.get("enginePct") is not None:
                    out.append({"id":it.get("id"),"name": it.get("name", "Strategy"), "params": params})
            if out: return out
            print("[strategies] file had no usable strategies — using default")
        except Exception as e:
            print("[strategies] could not read strategies file, using default:", e)
    cfg = json.load(open(CONFIG))
    return [{"name": cfg.get("name", "Default"), "params": cfg}]

def fetch_data(data_file):
    if data_file:
        with open(data_file, encoding="utf-8") as source:
            d = json.load(source)
        dates = d["dates"]
        return dates, d["tqqq"], d["vix"], d["tqqq_high"], d["tqqq_low"], d["tqqq_close"], d.get("qqq")
    T = yahoo("TQQQ", ohlc=True); V = yahoo("^VIX"); Q = yahoo("QQQ")
    dates = sorted(x for x in T["adj"] if x in V["adj"] and x in T["high"] and x in Q["adj"])
    sys.path.insert(0,os.path.dirname(HERE))
    from scripts.market_sessions import completed_sessions, require_sessions
    start=(dt.datetime.now(dt.timezone.utc).date()-dt.timedelta(days=420)).isoformat()
    require_sessions([x for x in dates if x>=start],completed_sessions(start))
    with open(os.path.join(HERE, "..", "data", "strategy_data.json"), encoding="utf-8") as source:
        base = json.load(source)
    ref = base["dates"][-1]
    if ref not in dates:
        raise ValueError("No common signal session")
    extra = [x for x in dates if x > ref]
    def extend(key, raw, factor):
        return base[key] + [math.floor(raw[x]*factor*1e6+0.5)/1e6 for x in extra]
    scale = base["tqqq_close"][-1] / T["close"][ref]
    return (base["dates"] + extra,
            extend("tqqq", T["adj"], base["tqqq"][-1]/T["adj"][ref]),
            extend("vix", V["adj"], 1),
            extend("tqqq_high", T["high"], scale), extend("tqqq_low", T["low"], scale),
            extend("tqqq_close", T["close"], scale),
            extend("qqq", Q["adj"], base["qqq"][-1]/Q["adj"][ref]))

def evaluate(p, dates, tq, vx, hi, lo, cl, qq=None, at_index=None):
    if not len(dates)==len(hi)==len(lo)==len(cl) or any(not (0 < l <= c <= h) for l,c,h in zip(lo,cl,hi)):
        raise ValueError("Invalid TQQQ range")
    sma, rsi, vol = indicators(tq, int(p["smaWindow"]), int(p["rsiWindow"]), int(p["volWindow"]))
    adx = compute_adx(hi, lo, cl, int(p.get("adxWindow", 14)))
    er = compute_er(tq, int(p.get("erWindow", 10)))
    i = (len(dates) - 1) if at_index is None else (at_index % len(dates))
    below = trend_state(tq, sma, float(p.get("trendBuffer") or 0)); bear = None
    if p.get("bearShortOnly"):   # QQQ against its 200-day average
        if not qq or i < 199: raise ValueError("Bear-market-only shorting needs 200 sessions of QQQ prices")
        bear = qq[i] < sum(qq[i-199:i+1])/200
    tw = target(tq[i], sma[i], rsi[i], vol[i], vx[i], adx[i], er[i], p, below[i], bear)
    bd = (f"trend {'BELOW' if tw['below'] else 'above'} {int(p['smaWindow'])}d SMA"
          f" · vol {tw['vol']:.0f}% · RSI {tw['rsi']:.0f} · ADX {('%.0f'%tw['adx']) if tw['adx'] is not None else '?'}"
          f" · ER {('%.2f'%tw['er']) if tw['er'] is not None else '?'} · VIX {tw['vix']:.0f}"
          + (" · WHIPSAW→TLT" if tw['whip'] else "") + (" · VIX-safety→TLT" if tw['safety'] else "") + (" · QQQ above 200d→hedge in T-bills" if tw['cash'] else "")
          + (" · OVERSOLD-VETO" if tw['vetoed'] else ""))
    return dates[i], tw, bd

def allocation_change(tw, previous, params, prior_anchor=None):
    target = {key: tw[key] for key in ("tqqq", "sqqq", "jepq", "tlt", "bil")}
    def symbols(weights, anchor):
        values = {k: weights.get(k, 0) for k in target if k != "jepq"}
        values[anchor] = values.get(anchor, 0) + weights.get("jepq", 0)
        return values
    anchor = params.get("anchorKey", "jepq")
    old, new = symbols(previous, prior_anchor or anchor), symbols(target, anchor)
    drift = sum(abs(new.get(k, 0) - old.get(k, 0)) for k in sorted(old.keys() | new.keys()))
    threshold = float(params.get("rebalanceBand", 5)) / 100 if params.get("rebalance") == "signal" else 0.005
    return target, drift, threshold, drift > threshold + 1e-10


def main():
    args = sys.argv[1:]; force = "--force" in args; dry = "--dry-run" in args
    data_file = args[args.index("--data")+1] if "--data" in args else None
    at_index = int(args[args.index("--at-index")+1]) if "--at-index" in args else None
    strategies = load_strategies()
    dates, tq, vx, hi, lo, cl, qq = fetch_data(data_file)
    state = {}
    if os.path.exists(STATE):
        try: state = json.load(open(STATE))
        except Exception: state = {}
    if not isinstance(state.get("strategies"), dict):
        old = state if state.get("target") else {}
        state = {"strategies": ({"Default": old} if old else {})}
    sstate = state["strategies"]
    sig = config_sig(strategies)
    if not dry and not data_file and state.get("alertConfigSig") and state["alertConfigSig"] != sig:
        names = ", ".join(s["name"] for s in strategies)
        cbody = chr(10).join(["ALERT SETTINGS CHANGED", "Now monitoring %d strategy(ies):" % len(strategies), "  " + names, "", "Detected at the scheduled check.", "Educational tool, not investment advice."])
        print("[config-change] settings changed since last run - notifying")
        deliver_manual("[Strategy] Alert settings changed", cbody)
    state["alertConfigSig"] = sig
    print(f"Evaluating {len(strategies)} strategy(ies): " + ", ".join(s["name"] for s in strategies))
    failures=[]
    for s in strategies:
        name = s["name"]; p = dict(s["params"]); alab = p.get("anchorKey","jepq").upper()
        duplicate=sum(x["name"]==name for x in strategies)>1
        key="id:"+s["id"] if s.get("id") else "name:"+name
        try:
            if duplicate and not s.get("id"):
                raise ValueError("ambiguous name without ID")
            if not 5<=p["smaWindow"]<=250 or not 5<=p["volWindow"]<=120 or not 2<=p["rsiWindow"]<=50:
                raise ValueError("unsupported signal window")
            asof, tw, bd = evaluate(p, dates, tq, vx, hi, lo, cl, qq, at_index)
        except (KeyError,IndexError,TypeError,ValueError,ArithmeticError) as exc:
            failures.append(f"{name} - {exc}")
            continue
        prior=sstate.get(key)
        if not duplicate:
            for alias in ("name:"+name,name):
                if alias!=key and not alias.startswith("id:"):
                    prior=prior or sstate.get(alias)
                    sstate.pop(alias,None)
        else:
            name+=f" [{s['id']}]"
        prev = prior or {}; pw_ = prev.get("target", {})
        tgt, drift, thr, changed = allocation_change(tw, pw_, p, prev.get("anchorKey"))
        head = "Whipsaw → TLT" if tw["whip"] else tw["state"]
        tag = f"{name}  [{int(p['enginePct'])}% engine / {alab} anchor]"
        print(f"[{name}] as of {asof}: {head} (score {tw['h']:.2f}) -> {pctw(tw,alab)}  changed={changed} (drift {drift:.3f} vs threshold {thr:.3f})")
        print("   " + bd)
        if changed or force:
            prev_str = pctw({**tw, **{k:pw_.get(k,0) for k in tgt}}, (prev.get("anchorKey") or alab).upper()) if pw_ else "n/a (first run)"
            _mode = p.get("rebalance", "weekly"); _bp = p.get("rebalanceBand", 5)
            if _mode == "signal": cadence = f"Evaluated each trading day; rebalances only when drift exceeds the {_bp}% band."
            elif _mode == "daily": cadence = "Rebalances every trading day."
            elif _mode == "monthly": cadence = "Rebalances at the start of each month."
            else: cadence = "Rebalances at the start of each week (signal as of the prior Friday close)."
            subject = f"[Strategy] {name}: TARGET → {head} ({pctw(tw,alab)})"
            body = (f"LEVERAGED ROTATION — TARGET CHANGE\nStrategy: {tag}\nAs of {asof}\n\n"
                    f"State : {head}  (hedge score {tw['h']:.2f} / 1.0)\n"
                    f"Target: {pctw(tw,alab)}\nPrev  : {prev_str}\n\nSignals: {bd}\n\n"
                    f"Anchor sleeve = {alab}. {cadence}\n"
                    f"Educational tool, not investment advice.")
            if dry: print("\n--- DRY RUN, would send ---\n"+subject+"\n\n"+body+"\n")
            else: deliver_manual(subject,body)
        else:
            print("   no change — no alert sent")
        sstate[key] = {"anchorKey": p.get("anchorKey","jepq"), "asof": asof, "state": head, "score": round(tw["h"],4), "target": tgt,
                        "breakdown": bd, "updated": dt.datetime.utcnow().isoformat()+"Z"}
    if not dry and not data_file:
        json.dump(state, open(STATE,"w"), indent=2); print("state.json updated")

    if failures:
        print("Incomplete alert coverage", failures)
        if not dry and not data_file:
            deliver_manual("[Strategy] Incomplete alert coverage", "\n".join(failures))
            raise SystemExit(1)

if __name__=="__main__": main()
