(function () {
  "use strict";
  const E = window.Engine, D = window.DATA, META = D.meta;
  const $ = id => document.getElementById(id);
  const AINFO = META.anchors || {};
  const ALABEL = k => k.toUpperCase();
  const cssVar = n => (getComputedStyle(document.body).getPropertyValue(n) || "").trim() || "#64748b";
  function applyTheme(dark) {
    document.body.classList.toggle("dark", dark);
    const b = $("themeToggle"); if (b) b.innerHTML = dark ? "&#9728; Light" : "&#127769; Dark";
    try { localStorage.setItem("lrs_theme", dark ? "dark" : "light"); } catch (e) {}
    if (lastRun) renderChart(currentChartType);
  }

  const PALETTE = ["#6366f1", "#0ea5e9", "#d97706", "#7c3aed", "#db2777", "#0d9488", "#65a30d"];
  const DEFAULTS = {
    initialCapital: 100000, startDate: D.dates[0], endDate: D.dates[D.dates.length - 1],
    enginePct: 70, anchorKey: "jepq", anchorYield: (AINFO.jepq ? AINFO.jepq.yield_ : 10),
    smaWindow: 50, volWindow: 20, volThresh: 60,
    rsiWindow: 14, rsiOverheat: 75, rsiOversold: 30,
    wTrend: 0.4, wVol: 0.3, wRsiHot: 0.3, wRsiCold: -0.3, vixThresh: 40,
    lookup: [{ h: 0, f: 0 }, { h: 0.3, f: 0.2143 }, { h: 0.4, f: 0.4 }, { h: 0.7, f: 0.7143 }, { h: 1, f: 1 }],
    vetoRsiOversold: true, safetySwitch: true, jepqRouteIncome: true,
    whipsaw: false, whipsawDetector: "both", adxWindow: 14, adxThresh: 20, erWindow: 10, erThresh: 0.30,
    rebalance: "weekly", executeTiming: "nextOpen", closeFill: "realistic", rebalanceBand: 5, signalLagDays: 1,
    trendBuffer: 0, bearShortOnly: false,
    accountType: "taxable", stRate: 35, ltRate: 15, incomeRate: 35,
    tradingCostBps: 5, extraMgmtFeePct: 0, riskFreePct: 4.3
  };
  const RANGES = {
    enginePct: [0, 100], anchorYield: [0, 20], smaWindow: [5, 250], trendBuffer: [0, 8], volWindow: [5, 120], volThresh: [10, 150],
    rsiWindow: [2, 50], rsiOverheat: [50, 95], rsiOversold: [5, 50],
    wTrend: [0, 1], wVol: [0, 1], wRsiHot: [0, 1], wRsiCold: [-1, 0], vixThresh: [10, 90],
    adxWindow: [5, 50], adxThresh: [5, 50], erWindow: [3, 40], erThresh: [0, 1],
    rebalanceBand: [0, 50], stRate: [0, 60], ltRate: [0, 40], incomeRate: [0, 60],
    tradingCostBps: [0, 50], extraMgmtFeePct: [0, 3], riskFreePct: [0, 10], initialCapital: [1000, 1e8]
  };
  let params = structuredClone(DEFAULTS);
  let prevAnchor = params.anchorKey;
  let versions = [];
  const candidates = /*__COMPARISONS__*/[];
  function comparisonControls(){
    const host=$("candidateVersions");
    const inputs=candidates.map(v=>{
      const label=document.createElement("label"),box=document.createElement("input");
      box.type="checkbox";box.dataset.candidate=v.id;box.style.accentColor=v.color;
      try{box.checked=localStorage.getItem("paper_compare_"+v.id)==="1"}catch{}
      label.className="chip";label.style.borderColor=v.color;
      label.append(box,document.createTextNode(" "+v.name));host.append(label);
      return box;
    });
    const all=document.createElement("button");
    all.className="btn";host.append(all);
    const sync=()=>{all.textContent=inputs.every(x=>x.checked)?"Hide three":"Compare all three"};
    function changed(){
      for(const box of inputs)try{localStorage.setItem("paper_compare_"+box.dataset.candidate,box.checked?"1":"0")}catch{}
      sync();run();
    }
    all.onclick=()=>{const show=!inputs.every(x=>x.checked);inputs.forEach(x=>x.checked=show);changed()};
    inputs.forEach(x=>x.onchange=changed);sync();
  }
  let backup, ownerPanel, freshBrowser = false;
  let editingVersionId = null;
  let compare = { qqq: true, tqqq: true, sqqq: true, ver: {} };
  let chart = null, currentChartType = "equity";
  let lastRun = null;
  let storageBlocked = false;

  const pct = (x, d = 2) => (x == null || isNaN(x)) ? "&mdash;" : (x * 100).toFixed(d) + "%";
  const pct1 = x => pct(x, 1);
  const num = (x, d = 2) => (x == null || isNaN(x)) ? "&mdash;" : x.toFixed(d);
  const money = x => (x == null || isNaN(x)) ? "&mdash;" : "$" + Math.round(x).toLocaleString("en-US");
  const moneyShort = x => {
    if (x == null || isNaN(x)) return "&mdash;";
    const a = Math.abs(x);
    if (a >= 1e6) return (x < 0 ? "-$" : "$") + (a / 1e6).toFixed(2) + "M";
    if (a >= 1e3) return (x < 0 ? "-$" : "$") + (a / 1e3).toFixed(0) + "k";
    return (x < 0 ? "-$" : "$") + a.toFixed(0);
  };
  const ANCHOR_KEYS = ["jepq", "jepi", "qyld", "schd", "bil", "adx"];
  const ANCHOR_LABELS = { jepq: "JEPQ — JPMorgan Nasdaq income", jepi: "JEPI — JPMorgan S&P income",
    qyld: "QYLD — Nasdaq covered call", schd: "SCHD — dividend growth", bil: "BIL — 1-3mo T-bills (cash)", adx: "ADX — Adams Diversified Equity" };
  const DET_LABELS = { both: "ADX & ER (both, selective)", either: "ADX or ER (either)", adx: "ADX only", er: "Efficiency Ratio only" };
  const REBAL_LABELS = { weekly: "Weekly (Fri→Mon)", monthly: "Monthly", daily: "Daily", signal: "Signal-driven (daily eval, trade on drift)" };
  const TIMING_LABELS = { nextOpen: "Next session open estimate", sameClose: "Same day, about 15 minutes before the close" };
  const FILL_LABELS = { realistic: "Realistic (last minutes simulated)", exact: "Exact close (overstates returns)" };
  const ACCT_LABELS = { taxable: "Taxable (brokerage)", taxAdvantaged: "Tax-advantaged (IRA/401k)" };

  const GROUPS = [
    { title: "Capital & backtest window", items: [
      { key: "initialCapital", label: "Starting capital", type: "number", step: 1000 },
      { key: "startDate", label: "Start date", type: "date" },
      { key: "endDate", label: "End date", type: "date" } ] },
    { title: "Allocation split", items: [
      { key: "enginePct", label: "Engine sleeve (TQQQ/SQQQ)", type: "slider", min: 0, max: 100, step: 5, suffix: "%" } ] },
    { title: "Anchor sleeve (the rest)", items: [
      { key: "anchorKey", label: "Anchor fund", type: "select", options: ANCHOR_KEYS, optionLabels: ANCHOR_LABELS },
      { key: "anchorYield", label: "Anchor distribution yield", hint: "annual; auto-set per fund", type: "number", step: 0.5, suffix: "%" } ] },
    { title: "Rebalancing", items: [
      { key: "rebalance", label: "Cadence", type: "select", options: ["weekly", "monthly", "daily", "signal"], optionLabels: REBAL_LABELS },
      { key: "executeTiming", label: "Execution timing", type: "select", options: ["nextOpen", "sameClose"], optionLabels: TIMING_LABELS },
      { key: "closeFill", label: "Near-close fills in backtest", hint: "same-day timing only", type: "select", options: ["realistic", "exact"], optionLabels: FILL_LABELS },
      { key: "rebalanceBand", label: "Rebalance band", hint: "signal mode: sum of absolute weight differences, percentage points", type: "number", step: 1, suffix: "%" } ] },
    { title: "Whipsaw filter (parks engine in TLT)", items: [
      { key: "whipsaw", label: "Enable whipsaw filter", type: "switch" },
      { key: "whipsawDetector", label: "Detector", type: "select", options: ["both", "either", "adx", "er"], optionLabels: DET_LABELS },
      { key: "adxWindow", label: "ADX period", type: "number", step: 1, suffix: "d" },
      { key: "adxThresh", label: "ADX choppy threshold", hint: "below = whipsaw", type: "number", step: 1 },
      { key: "erWindow", label: "Efficiency Ratio window", type: "number", step: 1, suffix: "d" },
      { key: "erThresh", label: "ER choppy threshold", hint: "below = whipsaw", type: "number", step: 0.05 } ] },
    { title: "Trend & volatility signals", items: [
      { key: "smaWindow", label: "Trend SMA window", hint: "TQQQ below it &rarr; +score", type: "number", step: 1, suffix: "d" },
      { key: "trendBuffer", label: "Trend buffer", hint: "trend flips only this far past the average; 0 = off", type: "number", step: 1, suffix: "%" },
      { key: "volWindow", label: "Volatility lookback", type: "number", step: 1, suffix: "d" },
      { key: "volThresh", label: "High-volatility threshold", hint: "annualized", type: "number", step: 1, suffix: "%" } ] },
    { title: "RSI signals", items: [
      { key: "rsiWindow", label: "RSI period", type: "number", step: 1, suffix: "d" },
      { key: "rsiOverheat", label: "Overbought level", hint: "above &rarr; +score", type: "number", step: 1 },
      { key: "rsiOversold", label: "Oversold level", hint: "below &rarr; &minus;score & veto", type: "number", step: 1 } ] },
    { title: "Hedge-score weights", items: [
      { key: "wTrend", label: "Downtrend weight", type: "number", step: 0.05 },
      { key: "wVol", label: "High-volatility weight", type: "number", step: 0.05 },
      { key: "wRsiHot", label: "Overbought weight", type: "number", step: 0.05 },
      { key: "wRsiCold", label: "Oversold weight", hint: "negative", type: "number", step: 0.05 } ] },
    { title: "Allocation lookup (score &rarr; SQQQ share of engine)", items: [
      { key: "lookup", type: "lookup" },
      { key: "vixThresh", label: "VIX safety threshold", hint: "above &rarr; hedge to TLT", type: "number", step: 1 } ] },
    { title: "Rules", items: [
      { key: "vetoRsiOversold", label: "Oversold veto (stay long)", type: "switch" },
      { key: "safetySwitch", label: "VIX safety switch (SQQQ&rarr;TLT)", type: "switch" },
      { key: "bearShortOnly", label: "Bear-market filter for new targets", hint: "Uses BIL outside bear markets. Existing positions follow the rebalance schedule and band.", type: "switch" },
      { key: "jepqRouteIncome", label: "Model anchor income purchases of TQQQ (backtest only)", type: "switch" } ] },
    { title: "Taxes", items: [
      { key: "accountType", label: "Account type", type: "select", options: ["taxable", "taxAdvantaged"], optionLabels: ACCT_LABELS },
      { key: "stRate", label: "Short-term rate", hint: "ordinary income", type: "number", step: 1, suffix: "%" },
      { key: "ltRate", label: "Long-term rate", type: "number", step: 1, suffix: "%" },
      { key: "incomeRate", label: "Income/distribution rate", type: "number", step: 1, suffix: "%" } ] },
    { title: "Costs & assumptions", items: [
      { key: "tradingCostBps", label: "Trading cost per rebalance", hint: "bps on turnover", type: "number", step: 1 },
      { key: "extraMgmtFeePct", label: "Extra annual fee", hint: "fund ERs already in prices", type: "number", step: 0.05, suffix: "%" },
      { key: "riskFreePct", label: "Risk-free rate", hint: "for Sharpe/Sortino", type: "number", step: 0.1, suffix: "%" } ] }
  ];

  function buildControls() {
    // Older local snapshots may store an empty field instead of omitting it.
    if(params.trendBuffer==null||params.trendBuffer==="")params.trendBuffer=DEFAULTS.trendBuffer;
    const host = $("controlGroups"); host.innerHTML = "";
    GROUPS.forEach(g => {
      const wrap = document.createElement("div"); wrap.className = "group";
      wrap.innerHTML = `<div class="section-title" style="margin-bottom:6px">${g.title}</div>`;
      g.items.forEach(it => wrap.appendChild(buildControl(it)));
      host.appendChild(wrap);
    });
    syncControlsFromParams();
    host.querySelectorAll("[data-lk]").forEach(el=>el.addEventListener("change",onControlChange));
  }
  function buildControl(it) {
    const row = document.createElement("div");
    if (it.type === "lookup") { row.innerHTML = renderLookup(); return row; }
    row.className = "ctl";
    const lab = document.createElement("label");
    lab.innerHTML = it.label + (it.hint ? ` <span class="hint">(${it.hint})</span>` : "");
    row.appendChild(lab);
    let input;
    if (it.type === "switch") {
      const w = document.createElement("span"); w.className = "switch";
      input = document.createElement("input"); input.type = "checkbox"; input.id = "c_" + it.key;
      w.appendChild(input); row.appendChild(w); input.addEventListener("change", onControlChange);
    } else if (it.type === "select") {
      input = document.createElement("select"); input.id = "c_" + it.key;
      it.options.forEach(o => { const op = document.createElement("option"); op.value = o; op.textContent = it.optionLabels ? it.optionLabels[o] : o; input.appendChild(op); });
      row.appendChild(input); input.addEventListener("change", onControlChange);
    } else if (it.type === "slider") {
      const box = document.createElement("span"); box.style.cssText = "display:flex;align-items:center;gap:8px";
      input = document.createElement("input"); input.type = "range"; input.id = "c_" + it.key;
      input.min = it.min; input.max = it.max; input.step = it.step;
      const out = document.createElement("b"); out.id = "o_" + it.key; out.style.minWidth = "70px"; out.style.textAlign = "right";
      box.appendChild(input); box.appendChild(out); row.appendChild(box);
      input.addEventListener("input", () => sliderOut(it.key, input.value, it.suffix));
      input.addEventListener("change", onControlChange);
    } else {
      const box = document.createElement("span"); box.style.cssText = "display:flex;align-items:center;gap:5px";
      input = document.createElement("input"); input.type = it.type === "date" ? "date" : "number";
      input.id = "c_" + it.key; if (it.step) input.step = it.step;
      if(RANGES[it.key]) [input.min,input.max]=RANGES[it.key];
      if (it.type === "date") { input.min = D.dates[0]; input.max = D.dates[D.dates.length - 1]; }
      box.appendChild(input);
      if (it.suffix) { const s = document.createElement("span"); s.className = "hint"; s.textContent = it.suffix; box.appendChild(s); }
      row.appendChild(box); input.addEventListener("change", onControlChange);
    }
    return row;
  }
  const lookupPercent=f=>String(Number((f*100).toPrecision(15)));
  function renderLookup() {
    let rows = params.lookup.map((r, i) =>
      `<tr><td><input data-lk="${i}" data-f="h" value="${r.h}"></td><td><input data-lk="${i}" data-f="f" value="${lookupPercent(r.f)}">%</td></tr>`).join("");
    return `<table class="lookup-table"><thead><tr><th>Hedge score</th><th>SQQQ % of engine</th></tr></thead><tbody>${rows}</tbody></table>`;
  }
  function sliderOut(key, val, suffix) {
    const o = $("o_" + key); if (o) o.innerHTML = val + (suffix || "") + (key === "enginePct" ? ` <span class="hint">/ ${100 - val}% anchor</span>` : "");
  }
  function syncControlsFromParams() {
    GROUPS.forEach(g => g.items.forEach(it => {
      if (it.type === "lookup") return;
      const el = $("c_" + it.key); if (!el) return;
      if (it.type === "switch") el.checked = !!params[it.key]; else el.value = params[it.key];
      if (it.type === "slider") sliderOut(it.key, el.value, it.suffix);
    }));
    document.querySelectorAll("[data-lk]").forEach(inp => {
      const i = +inp.dataset.lk, f = inp.dataset.f;
      inp.value = f === "h" ? params.lookup[i].h : lookupPercent(params.lookup[i].f);
    });
  }
  function readParams() {
    const p = structuredClone(params);
    GROUPS.forEach(g => g.items.forEach(it => {
      if (it.type === "lookup") return;
      const el = $("c_" + it.key); if (!el) return;
      if (it.type === "switch") p[it.key] = el.checked;
      else if (it.type === "select") p[it.key] = el.value;
      else if (it.type === "date") p[it.key] = el.value;
      else p[it.key] = el.value.trim()==="" ? NaN : +el.value;
    }));
    const lk = [];
    document.querySelectorAll("[data-lk]").forEach(inp => {
      const i = +inp.dataset.lk, f = inp.dataset.f; lk[i] = lk[i] || {};
      const original=params.lookup[i]?.f;
      lk[i][f] = !inp.value.trim()?NaN:f==="h" ? +inp.value :
        original!=null && inp.value===lookupPercent(original) ? original : Number(inp.value)/100;
    });
    if (lk.length) p.lookup = lk.filter(Boolean);
    return p;
  }
  function settingsProblem(p){
    for(const [key,[lo,hi]] of Object.entries(RANGES)){
      const n=p[key];
      if(!Number.isFinite(n)||n<lo||n>hi)return key+" must be between "+lo+" and "+hi+".";
      if(key.endsWith("Window")&&!Number.isInteger(n))return key+" requires a whole number of sessions.";
    }
    if(!p.startDate||!p.endDate||p.startDate>=p.endDate||!Number.isFinite(Date.parse(p.startDate)+Date.parse(p.endDate)))return "Select a valid start and later end date.";
    if(!Array.isArray(p.lookup)||!p.lookup.length||p.lookup.some((v,i)=>!v||![v.h,v.f].every(x=>Number.isFinite(x)&&x>=0&&x<=1)||(i&&v.h<=p.lookup[i-1].h)))return "Use increasing hedge scores from 0 to 1 and allocations from 0 to 100%.";
    return "";
  }
  function checkedSettings(){
    const p=readParams(), problem=settingsProblem(p);
    if(problem)throw Error(problem);
    return p;
  }
  function disableOutputs(value){
    for(const id of ["btnSave","btnUpdate","btnExportVers","btnExportCfg","btnPdf","btnExportMd","btnPaperSave","paperActiveSel","applyAlertList","btnExportStrats"]){
      if($(id))$(id).disabled=value;
    }
  }
  function onControlChange() {
    const next=readParams();
    if(settingsProblem(next)){run();return}
    params = next;
    if (params.anchorKey !== prevAnchor) {
      const y = AINFO[params.anchorKey] ? AINFO[params.anchorKey].yield_ : params.anchorYield;
      params.anchorYield = y; const el = $("c_anchorYield"); if (el) el.value = y; prevAnchor = params.anchorKey;
    }
    updateSummary(); persist(); run();
  }

  function stateForScore(h) {
    if (h <= 0.001) return ["Bull Run", "#16a34a"];
    if (h < 0.35) return ["Weakness", "#ca8a04"];
    if (h < 0.55) return ["Bear Entry", "#ea580c"];
    if (h < 0.85) return ["Full Crash", "#dc2626"];
    return ["Panic", "#7f1d1d"];
  }
  function updateSummary() {
    const p = params, anchor = 100 - p.enginePct, aLab = ALABEL(p.anchorKey);
    const _st = $("subTitle");
    if (_st) _st.innerHTML = p.enginePct + "% Engine (TQQQ/SQQQ) + " + anchor + "% " + aLab + " anchor · " + (p.safetySwitch ? "VIX safety &rarr; TLT · " : "") + (p.bearShortOnly ? "bear-filtered targets · " : "") + (p.whipsaw ? "whipsaw &rarr; TLT · " : "") + (p.accountType === "taxable" ? "after-tax · " : "") + "vs QQQ, TQQQ &amp; SQQQ";
    const sweep = p.jepqRouteIncome ? `${aLab}'s ~${p.anchorYield}%/yr income funds simulated TQQQ purchases (backtest only)` : `${aLab}'s income stays in ${aLab}`;
    const veto = p.vetoRsiOversold ? `If RSI &lt; <b>${p.rsiOversold}</b> the hedge is <b>vetoed</b>.` : `Oversold veto <b>off</b>.`;
    const safety = p.safetySwitch ? `If <b>VIX</b> &gt; <b>${p.vixThresh}</b>, the SQQQ hedge goes to <b>TLT</b>.` : `VIX safety switch <b>off</b>.`;
    let whip = p.whipsaw ? `<b>Whipsaw filter ON</b> (${p.whipsawDetector}): in choppy markets the entire engine parks in <b>TLT</b>.` : `Whipsaw filter <b>off</b>.`;
    const bear = p.bearShortOnly ? ` New targets use SQQQ only when <b>QQQ is below its 200-day average</b>. Otherwise they use BIL. Existing shorts can remain until a rebalance.` : "";
    const cadence = p.rebalance === "signal"
      ? `Evaluated <b>daily</b>; trades only when holdings differ from target by more than <b>${p.rebalanceBand}%</b>`
      : `Rebalanced <b>${p.rebalance}</b>`;
    const timing = p.executeTiming === "sameClose" ? (p.closeFill === "exact" ? "modeled at the exact close (<b>overstates returns</b>: the Worker decides 9–20 minutes earlier)" : "decided and filled about 15 minutes before the close, with the rest of the day simulated (fixed path, prior-session ADX and VIX)") : "executed at the next session's open (overnight gap included, like the live account)";
    const taxLine = p.accountType === "taxable"
      ? `<b>Taxable account:</b> short-term gains taxed at <b>${p.stRate}%</b>, long-term at <b>${p.ltRate}%</b>, income at <b>${p.incomeRate}%</b>. All performance below is <b>after-tax</b>.`
      : `<b>Tax-advantaged account</b> (IRA/401k) — no taxes modeled.`;
    $("summary").innerHTML =
      `Capital splits <b>${anchor}%</b> into <b>${aLab}</b> and <b>${p.enginePct}%</b> rotating between TQQQ and SQQQ by a 0–1 hedge score ` +
      `(+${p.wTrend} below ${p.smaWindow}d SMA${p.trendBuffer > 0 ? ` with a ${p.trendBuffer}% buffer` : ""}, +${p.wVol} if ${p.volWindow}d vol &gt; ${p.volThresh}%, +${p.wRsiHot} if RSI&gt;${p.rsiOverheat}, ${p.wRsiCold} if RSI&lt;${p.rsiOversold}). ` +
      `${whip} ${veto} ${safety}${bear} ${cadence}, ${timing}; ${sweep}. Costs <b>${p.tradingCostBps} bps</b>/rebalance. ${taxLine}`;
  }

  const NUM_FIELDS = {
    adxthreshold: "adxThresh", adxthresh: "adxThresh", adx: "adxThresh", erthreshold: "erThresh", efficiency: "erThresh", er: "erThresh",
    vixthresh: "vixThresh", vix: "vixThresh", engine: "enginePct", bull: "enginePct", leverage: "enginePct",
    sma: "smaWindow", trend: "smaWindow", volthresh: "volThresh", volatility: "volThresh", vol: "volThresh",
    overbought: "rsiOverheat", overheat: "rsiOverheat", oversold: "rsiOversold",
    cost: "tradingCostBps", commission: "tradingCostBps", bps: "tradingCostBps", fee: "extraMgmtFeePct",
    yield: "anchorYield", income: "anchorYield", riskfree: "riskFreePct", capital: "initialCapital",
    band: "rebalanceBand", buffer: "trendBuffer", "short-term": "stRate", shortterm: "stRate", "long-term": "ltRate", longterm: "ltRate", incometax: "incomeRate"
  };
  function num1(s) { const m = String(s).match(/-?\d+(\.\d+)?/); return m ? +m[0] : null; }
  function parseNL(text) {
    const t = " " + text.toLowerCase().replace(/[%,$]/g, " ").replace(/\s+/g, " ") + " ";
    const patch = {};
    if (/\b(reset|default)/.test(t)) return { __reset: true };
    if (/signal[- ]?driven|signal mode|trade on (drift|change)/.test(t)) patch.rebalance = "signal";
    else if (/\bdaily\b/.test(t)) patch.rebalance = "daily";
    else if (/\bweekly\b/.test(t)) patch.rebalance = "weekly";
    else if (/\bmonthly\b/.test(t)) patch.rebalance = "monthly";
    if (/before close|same.?day close|near close|sameclose/.test(t)) patch.executeTiming = "sameClose";
    else if (/next open|next.?day open/.test(t)) patch.executeTiming = "nextOpen";
    if (/tax[- ]?advantaged|ira|401k|roth|no tax/.test(t)) patch.accountType = "taxAdvantaged";
    else if (/taxable|brokerage|after.?tax/.test(t)) patch.accountType = "taxable";
    const am = t.match(/\b(?:anchor|use|switch to|swap to|set anchor to)\s+(jepq|jepi|qyld|schd|bil|adx|adams)\b/) || t.match(/\b(jepq|jepi|qyld|schd|bil|adams)\b/);
    if (am) { const ak = am[1] === "adams" ? "adx" : am[1]; patch.anchorKey = ak; patch.anchorYield = AINFO[ak] ? AINFO[ak].yield_ : undefined; }
    if (/\bwhipsaw\b|\bchop/.test(t)) patch.whipsaw = !/\b(off|disable|stop|no)\b/.test(t);
    if (/efficiency ratio only|\ber only\b/.test(t)) patch.whipsawDetector = "er";
    else if (/adx only/.test(t)) patch.whipsawDetector = "adx";
    else if (/\beither\b/.test(t)) patch.whipsawDetector = "either";
    const onoff = re => { const m = t.match(re); if (!m) return null; const seg = t.slice(Math.max(0, m.index - 12), m.index + m[0].length + 6); return /\b(off|disable|stop|no|without|remove)\b/.test(seg) ? false : true; };
    let v;
    if ((v = onoff(/safety switch|vix switch/)) !== null) patch.safetySwitch = v;
    if ((v = onoff(/bear.?(market)?.?only|short only in bear/)) !== null) patch.bearShortOnly = v;
    if ((v = onoff(/\bveto\b/)) !== null) patch.vetoRsiOversold = v;
    if (/route|sweep|reinvest/.test(t) && /income/.test(t)) patch.jepqRouteIncome = onoff(/income/) !== false;
    let m;
    if ((m = t.match(/from\s+((19|20)\d\d)(-\d\d-\d\d)?/))) patch.startDate = m[3] ? m[1] + m[3] : m[1] + "-01-01";
    if ((m = t.match(/(end date|until|through)\s+((19|20)\d\d)(-\d\d-\d\d)?/))) patch.endDate = m[4] ? m[2] + m[4] : m[2] + "-12-31";
    const keys = Object.keys(NUM_FIELDS).sort((a, b) => b.length - a.length);
    for (const k of keys) {
      const idx = t.indexOf(k); if (idx < 0) continue;
      const field = NUM_FIELDS[k]; if (patch[field] !== undefined) continue;
      const after = t.slice(idx + k.length, idx + k.length + 24);
      let n = num1(after); if (n === null) { const before = t.slice(Math.max(0, idx - 14), idx); n = num1(before); }
      if (n !== null) patch[field] = n;
    }
    return patch;
  }
  function clampPatch(patch) {
    const out = {}, notes = [];
    for (const [k, val] of Object.entries(patch)) {
      if (k === "__reset") { out.__reset = true; continue; }
      if (!(k in DEFAULTS) || val === undefined) continue;
      let v = val;
      if (typeof DEFAULTS[k] === "number") { v = +v; if (isNaN(v)) continue; if (RANGES[k]) { const [lo, hi] = RANGES[k]; v = Math.max(lo, Math.min(hi, v)); } }
      out[k] = v; notes.push(`${k} = ${typeof v === "number" ? v : "" + v}`);
    }
    return { out, notes };
  }
  function applyPatch(patch, source) {
    const { out, notes } = clampPatch(patch);
    if (out.__reset) { params = structuredClone(DEFAULTS); prevAnchor = params.anchorKey; buildControls(); updateSummary(); persist(); run(); return setNL("Reset to defaults."); }
    if (!notes.length) return setNL(`Couldn't map that. Try "anchor schd", "signal-driven rebalance", "tax-advantaged", "short-term 25", "engine 80%".`, true);
    const next={...readParams(),...out};
    if(settingsProblem(next))return setNL(settingsProblem(next),true);
    params=next;
    if (params.anchorKey !== prevAnchor) prevAnchor = params.anchorKey;
    syncControlsAfterPatch(); updateSummary(); persist(); run();
    setNL(`Applied via ${source}: ${notes.join("; ")}.`);
  }
  function syncControlsAfterPatch() {
    GROUPS.forEach(g => g.items.forEach(it => {
      if (it.type === "lookup") return;
      const el = $("c_" + it.key); if (!el) return;
      if (it.type === "switch") el.checked = !!params[it.key]; else el.value = params[it.key];
      if (it.type === "slider") sliderOut(it.key, el.value, it.suffix);
    }));
  }
  function setNL(msg, warn) { const el = $("nlStatus"); el.innerHTML = msg; el.style.color = warn ? "var(--red)" : "var(--muted)"; }
  async function applyNL() {
    const text = $("nlInput").value.trim(); if (!text) return;
    setNL("Interpreting&hellip;");
    if (window.cowork && typeof window.cowork.askClaude === "function") {
      try {
        const schema = Object.keys(DEFAULTS).filter(k => k !== "lookup").map(k => k + (RANGES[k] ? `[${RANGES[k][0]}..${RANGES[k][1]}]` : "")).join(", ");
        const prompt =
          `Translate a plain-English request into a JSON patch of strategy parameters.\nAllowed keys: ${schema}. ` +
          `Booleans: vetoRsiOversold, safetySwitch, jepqRouteIncome, whipsaw, bearShortOnly. anchorKey in ${ANCHOR_KEYS.join("|")} (adx=Adams equity fund). ` +
          `rebalance is "weekly"|"monthly"|"daily"|"signal". executeTiming is "nextOpen"|"sameClose". closeFill is "realistic"|"exact". trendBuffer=% past the SMA before the trend flips. accountType is "taxable"|"taxAdvantaged". ` +
          `whipsawDetector is "both"|"either"|"adx"|"er". enginePct=% in TQQQ/SQQQ (rest is anchor).\nCurrent: ${JSON.stringify(readParams())}.\nRequest: "${text}".\nReply with ONLY a JSON object of keys to change.`;
        const res = await window.cowork.askClaude(prompt, []);
        const txt = typeof res === "string" ? res : (res && (res.text || res.content || JSON.stringify(res)));
        const mm = txt && txt.match(/\{[\s\S]*\}/);
        if (mm) return applyPatch(JSON.parse(mm[0]), "AI");
        return applyPatch(parseNL(text), "parser");
      } catch (e) { return applyPatch(parseNL(text), "parser"); }
    }
    applyPatch(parseNL(text), "parser");
  }

  // build one full run with pretax + after-tax (display) metrics
  function buildRun(p, includeSqqq = false, dynamic = false) {
    p = { ...DEFAULTS, ...p };
    const bt = E.runBacktest(D, p, dynamic);
    if (bt.error) return { error: bt.error };
    const taxable = p.accountType === "taxable";
    const eq = taxable ? bt.equityAT : bt.equity;
    const qqqBH = E.buyHold(D.qqq, D.dates, bt.dates, p.initialCapital);
    const tqqqBH = E.buyHold(D.tqqq, D.dates, bt.dates, p.initialCapital);
    const qqqDisp = taxable ? E.buyHoldAfterTax(qqqBH, bt.dates, p) : qqqBH;
    const tqqqDisp = taxable ? E.buyHoldAfterTax(tqqqBH, bt.dates, p) : tqqqBH;
    const benchRet = E.seriesReturns(qqqDisp);
    let inverse;
    if(includeSqqq){
      const pre=E.buyHold(D.sqqq,D.dates,bt.dates,p.initialCapital);
      const values=taxable?E.buyHoldAfterTax(pre,bt.dates,p):pre;
      const m=E.metrics(values,bt.dates,benchRet,p);
      inverse={values,m,mPre:taxable?E.metrics(pre,bt.dates,E.seriesReturns(qqqBH),p):m,
        benchShort:E.benchmarkShortShare(pre,bt.dates),benchTax:pre.at(-1)-m.finalValue};
    }
    return {
      bt, taxable, eq, eqPre: bt.equity, qqqDisp, tqqqDisp, inverse,
      m: E.metrics(eq, bt.dates, benchRet, p),
      mPre: E.metrics(bt.equity, bt.dates, E.seriesReturns(qqqBH), p),
      mQ: E.metrics(qqqDisp, bt.dates, benchRet, p),
      mQpre: E.metrics(qqqBH, bt.dates, E.seriesReturns(qqqBH), p),
      mT: E.metrics(tqqqDisp, bt.dates, benchRet, p),
      mTpre: E.metrics(tqqqBH, bt.dates, E.seriesReturns(qqqBH), p),
      qShort:E.benchmarkShortShare(qqqBH,bt.dates), tShort:E.benchmarkShortShare(tqqqBH,bt.dates),
      qFinalPre: qqqBH[qqqBH.length - 1], tFinalPre: tqqqBH[tqqqBH.length - 1]
    };
  }
  function run() {
    const now = () => (window.performance && performance.now) ? performance.now() : Date.now();
    const t0 = now();
    try {
      const p = readParams();
      if ($("throughLatest").checked) p.endDate=D.dates.at(-1);
      const invalid=settingsProblem(p);
      if(invalid)throw Error(invalid);
      updateSummary();
      const overlays=candidates.filter(v=>document.querySelector('[data-candidate="'+v.id+'"]')?.checked);
      const selected=versions.filter(v=>compare.ver[v.id]!==false).concat(overlays);
      const common=Math.max(...[p,...selected.map(v=>({...DEFAULTS,...v.params}))].map(E.warmup));
      if (!D.dates[common]) throw Error("Insufficient shared history");
      if(p.startDate<D.dates[common]) p.startDate=D.dates[common];
      for(const v of selected){
        const issue=settingsProblem({...DEFAULTS,...v.params});
        if(issue)throw Error(v.name+" — "+issue);
      }
      const cur = buildRun(p,compare.sqqq!==false);
      if(cur.error) throw Error(cur.error);
      // Resolve duplicate imported colors for display without editing backup records.
      const used=new Set(["#64748b","#94a3b8","#ea580c","#cbd5e1",...candidates.map(v=>v.color)]);
      const display=versions.map(v=>{
        const saved=String(v.color||"").toLowerCase();
        const color=saved&&!used.has(saved)?saved:
          ["#7c3aed","#0891b2","#849000",...PALETTE].find(c=>!used.has(c))||saved;
        used.add(color);
        return {...v,color};
      });
      const versionRuns = display.concat(overlays).map(v => {
        const run=buildRun({...DEFAULTS,...v.params,startDate:p.startDate,endDate:p.endDate,initialCapital:p.initialCapital,
          riskFreePct:p.riskFreePct,accountType:p.accountType,stRate:p.stRate,ltRate:p.ltRate,incomeRate:p.incomeRate},false,overlays.includes(v)&&v.dynamic);
        if(compare.ver[v.id]!==false && (run.error||run.bt.dates[0]!==cur.bt.dates[0])) throw Error(v.name+" requires more shared history");
        return {v,run};
      });
      $("windowNote").textContent="Chart "+cur.bt.dates[0]+" – "+cur.bt.dates.at(-1)+" · Latest target "+D.dates.at(-1)+" · "+TIMING_LABELS[p.executeTiming]+
        (cur.bt.lateRange? " · Simulated TQQQ fills use historical daily ranges where available, a fixed path and prior-session ADX and VIX. The "+cur.bt.lateRange.paths+" runs ended between "+moneyShort(cur.bt.lateRange.low)+" and "+moneyShort(cur.bt.lateRange.high)+(cur.taxable?" before tax":""):"")+
        (cur.bt.bilFallbackDays?" · Missing BIL opens on "+cur.bt.bilFallbackDays+" sessions. Returns assigned to overnight holders.":"")+
        (cur.bt.anchorFallbackDays?" · Anchor uses close-to-close returns for "+cur.bt.anchorFallbackDays+" sessions without opening prices":"")+
        (cur.taxable?" · Tax accrues daily on realized gains and income and is settled at year-end. Benchmarks assume liquidation.":"");
      disableOutputs(false);
      if(settingsProblem(readParams())){
        for(const id of ["btnSave","btnUpdate","btnExportVers","btnExportCfg","paperActiveSel"])$(id).disabled=true;
      }
      lastRun = { p:{...p,startDate:cur.bt.dates[0],endDate:cur.bt.dates.at(-1)}, cur, versionRuns };
      renderKPIs(cur); renderChart(currentChartType); renderTable(); renderSignal(p); renderVersionChips(); renderCompareSel();
      if($("nlStatus").textContent.startsWith("Backtest error:"))setNL("");
      const s = $("runStamp"); if (s) s.textContent = "Updated " + new Date().toLocaleTimeString() + " · " + Math.round(now() - t0) + " ms";
    } catch (e) {
      lastRun=null;
      if(chart) chart.destroy(); chart=null;
      for(const key of ["kpis","cmpTable","chartNote","windowNote","signalAsOf","sigState","sigScore","sigBreak","sigAlloc","sigRebal","taxNote"]) if($(key)) $(key).textContent="";
      disableOutputs(true);renderPaperState();
      $("summary").textContent=e.message;
      const s = $("runStamp"); if (s) s.textContent = "Error: " + e.message;
      setNL("Backtest error: " + e.message + " (press F12 → Console for details)", true);
      if (window.console) console.warn(e.message);
    }
  }

  function renderKPIs(cur) {
    const m = cur.m, mQ = cur.mQ, beat = m.cagr - mQ.cagr, tx = cur.taxable;
    const items = [
      ["Final value" + (tx ? " (after-tax)" : ""), money(m.finalValue), moneyShort(m.finalValue)],
      ["CAGR" + (tx ? " (after-tax)" : ""), pct(m.cagr), (beat >= 0 ? "+" : "") + pct1(beat) + " vs QQQ"],
      ["Max drawdown", pct(m.maxDD), "Calmar " + num(m.calmar)],
      ["Sharpe", num(m.sharpe), "Sortino " + num(m.sortino)],
      ["Volatility", pct(m.volA), "ann."],
      tx ? ["Tax drag", pct(cur.mPre.cagr - m.cagr) + "/yr", "pretax CAGR " + pct(cur.mPre.cagr)]
         : ["Total return", pct(m.totalReturn, 0), m.years.toFixed(1) + " yrs"],
      ["Alpha vs QQQ", pct(m.alpha), "&beta; " + num(m.beta)],
      ["Worst year", pct(m.worstYear), "best " + pct(m.bestYear)]
    ];
    $("kpis").innerHTML = items.map(([k, v, s]) => `<div class="kpi"><div class="v">${v}</div><div class="k">${k}</div><div class="k" style="text-transform:none;color:var(--muted)">${s}</div></div>`).join("");
  }

  const proxyLine = {
    id: "proxyLine",
    afterDraw(c) {
      if (!["equity", "drawdown", "alloc"].includes(currentChartType)) return;
      const ak = lastRun ? lastRun.p.anchorKey : "jepq";
      const ai = AINFO[ak]; if (!ai || !ai.realStart || ai.realStart <= META.start) return;
      const x = c.scales.x; if (!x) return;
      const marker=c.data.labels.indexOf(ai.realStart);
      if(marker<0)return;
      const px=x.getPixelForValue(marker);
      if (!px || px < x.left || px > x.right) return;
      const ctx = c.ctx, top = c.chartArea.top, bot = c.chartArea.bottom;
      ctx.save(); ctx.strokeStyle = "#94a3b8"; ctx.setLineDash([4, 4]); ctx.lineWidth = 1;
      ctx.beginPath(); ctx.moveTo(px, top); ctx.lineTo(px, bot); ctx.stroke();
      ctx.setLineDash([]); ctx.fillStyle = cssVar("--tick"); ctx.font = "10px sans-serif";
      ctx.fillText("← " + ALABEL(ak) + " proxy", px - 78, top + 11); ctx.fillText("real →", px + 4, top + 11);
      ctx.restore();
    }
  };
  function alignToDates(masterDates, srcDates, srcVals) {
    const map = new Map(); srcDates.forEach((d, i) => map.set(d, srcVals[i]));
    return masterDates.map(d => map.has(d) ? map.get(d) : null);
  }
  function renderChart(type) {
    currentChartType = type;
    document.querySelectorAll("#chartTabs .tab").forEach(t => t.classList.toggle("active", t.dataset.chart === type));
    if (chart) { chart.destroy(); chart = null; }
    if (!lastRun) return;
    if (type === "annual") return renderAnnual();
    const { cur, versionRuns, p } = lastRun;
    const master = cur.bt.dates, idx = master.map((_,i)=>i);
    const labels = idx.map(i => master[i]); const pick = arr => idx.map(i => arr[i]);
    const ds = [];
    if (type === "equity" || type === "drawdown") {
      const mk = (label, dates, vals, color, width) => {
        const series = type === "equity" ? vals : E.drawdownSeries(vals);
        return { label, data: pick(alignToDates(master, dates, series)), borderColor: color, backgroundColor: type === "drawdown" ? color + "22" : "transparent", borderWidth: width || 1.6, pointRadius: 0, fill: type === "drawdown", tension: 0, spanGaps: true };
      };
      ds.push(mk("Strategy", master, cur.eq, cssVar("--ink"), 2.2));
      versionRuns.forEach(vr => { if (compare.ver[vr.v.id] !== false) ds.push(mk(vr.v.name, vr.run.bt.dates, vr.run.eq, vr.v.color, 1.5)); });
      if (compare.qqq) ds.push(mk("QQQ", master, cur.qqqDisp, "#64748b", 1.4));
      if (compare.tqqq) ds.push(mk("TQQQ", master, cur.tqqqDisp, "#94a3b8", 1.2));
      if(cur.inverse) ds.push(mk("SQQQ", master, cur.inverse.values, "#ea580c", 1.5));
    } else if (type === "alloc") {
      const w = cur.bt.wHist;
      const series = (sel, color, label) => ({ label, data: pick(w.map(x => x[sel] * 100)), borderColor: color, backgroundColor: color + "cc", borderWidth: 0, pointRadius: 0, fill: true, tension: 0, stack: "a" });
      ds.push(series("tqqq", "#2563eb", "TQQQ"));
      ds.push(series("sqqq", "#dc2626", "SQQQ"));
      ds.push(series("tlt", "#7c3aed", "TLT"));
      if (cur.bt.stats.avgBil > 0) ds.push(series("bil", "#0d9488", "BIL hedge"));
      ds.push(series("jepq", "#16a34a", p.anchorKey==="bil"?"BIL anchor":ALABEL(p.anchorKey)));
    }
    const isDD = type === "drawdown", isAlloc = type === "alloc";
    chart = new Chart($("mainChart"), {
      type: "line", data: { labels, datasets: ds }, plugins: [proxyLine],
      options: {
        responsive: true, maintainAspectRatio: false, animation: false, interaction: { mode: "index", intersect: false },
        scales: {
          x: { type: "category", ticks: { maxTicksLimit: 10, autoSkip: true, color: cssVar("--tick"), font: { size: 10 } }, grid: { display: false } },
          y: isAlloc ? { stacked: true, min: 0, max: 100, ticks: { callback: v => v + "%", color: cssVar("--tick"), font: { size: 10 } }, grid: { color: cssVar("--grid") } }
            : isDD ? { ticks: { callback: v => (v * 100).toFixed(0) + "%", color: cssVar("--tick"), font: { size: 10 } }, grid: { color: cssVar("--grid") } }
            : { type: $("logScale").checked ? "logarithmic" : "linear", ticks: { callback: v => moneyShort(v), color: cssVar("--tick"), font: { size: 10 } }, grid: { color: cssVar("--grid") } }
        },
        plugins: {
          legend: { position: "bottom", labels: { boxWidth: 12, boxHeight: 12, font: { size: 11 }, color: cssVar("--ink"), usePointStyle: true } },
          tooltip: { callbacks: { label: c => isAlloc ? `${c.dataset.label}: ${c.parsed.y == null ? "" : c.parsed.y.toFixed(0)}%` : isDD ? `${c.dataset.label}: ${c.parsed.y == null ? "" : (c.parsed.y * 100).toFixed(1)}%` : `${c.dataset.label}: ${c.parsed.y == null ? "" : money(c.parsed.y)}` } }
        }
      }
    });
    const taxTag = cur.taxable ? "After-tax. " : "";
    $("chartNote").innerHTML = isAlloc ? "Stacked sleeve weights over time. TLT can reflect whipsaw protection or the VIX safety switch."
      : isDD ? taxTag + "Peak-to-trough decline vs benchmarks."
      : taxTag + "Growth of " + money(lastRun.p.initialCapital) + ". Dashed line marks where the anchor's real data begins.";
  }
  function renderAnnual() {
    const { cur } = lastRun;
    const years = Object.keys(cur.m.yearReturns);
    const bar = (label, mm, color) => ({ label, data: years.map(y => mm.yearReturns[y]==null ? null : mm.yearReturns[y]*100), backgroundColor: color, borderWidth: 0, categoryPercentage: 0.8, barPercentage: 0.9 });
    const sets = [bar("Strategy", cur.m, cssVar("--ink"))];
    for(const {v,run} of lastRun.versionRuns) if(compare.ver[v.id]!==false) sets.push(bar(v.name,run.m,v.color));
    if (compare.qqq) sets.push(bar("QQQ", cur.mQ, "#64748b"));
    if (compare.tqqq) sets.push(bar("TQQQ", cur.mT, "#cbd5e1"));
    if(cur.inverse) sets.push(bar("SQQQ",cur.inverse.m,"#ea580c"));
    chart = new Chart($("mainChart"), {
      type: "bar", data: { labels: years, datasets: sets },
      options: { responsive: true, maintainAspectRatio: false, animation: false,
        scales: { x: { grid: { display: false }, ticks: { color: cssVar("--tick"), font: { size: 10 } } }, y: { ticks: { callback: v => v + "%", color: cssVar("--tick"), font: { size: 10 } }, grid: { color: cssVar("--grid") } } },
        plugins: { legend: { position: "bottom", labels: { boxWidth: 12, font: { size: 11 }, color: cssVar("--ink"), usePointStyle: true } }, tooltip: { callbacks: { label: c => `${c.dataset.label}: ${c.parsed.y == null ? "n/a" : c.parsed.y.toFixed(1) + "%"}` } } } }
    });
    $("chartNote").innerHTML = (cur.taxable ? "After-tax c" : "C") + "alendar-year returns vs benchmarks.";
  }

  const METRICS = [
    ["finalValue", "Final value", "money", 1], ["totalReturn", "Total return", "pct0", 1],
    ["cagr", "CAGR", "pct", 1], ["volA", "Volatility (ann.)", "pct", -1],
    ["sharpe", "Sharpe", "num", 1], ["sortino", "Sortino", "num", 1],
    ["maxDD", "Max drawdown", "pct", 1], ["calmar", "Calmar", "num", 1],
    ["beta", "Beta vs QQQ", "num", 0], ["alpha", "Alpha vs QQQ (ann.)", "pct", 1],
    ["upCap", "Up capture", "pctRaw", 1], ["dnCap", "Down capture", "pctRaw", -1],
    ["bestYear", "Best year", "pct", 1], ["worstYear", "Worst year", "pct", 1],
    ["posDays", "Positive days", "pct", 1], ["var95", "Daily VaR 95%", "pct", 1], ["cvar95", "Daily CVaR 95%", "pct", 1]
  ];
  function fmtMetric(kind, v) {
    if (v == null || isNaN(v)) return "&mdash;";
    if (kind === "money") return moneyShort(v);
    if (kind === "pct") return pct(v);
    if (kind === "pct0") return pct(v, 0);
    if (kind === "pctRaw") return v.toFixed(0) + "%";
    return v.toFixed(2);
  }
  function renderTable() {
    const { cur, versionRuns } = lastRun;
    const taxable = cur.taxable;
    const cols = [{ name: "Strategy", m: cur.m, mPre: cur.mPre, st: cur.bt.stats, tax: cur.bt.tax, strat: true }];
    versionRuns.forEach(vr => { if (compare.ver[vr.v.id] !== false) cols.push({ name: vr.v.name, m: vr.run.m, mPre: vr.run.mPre, st: vr.run.bt.stats, tax: vr.run.bt.tax, strat: true, color: vr.v.color }); });
    if (compare.qqq) cols.push({ name: "QQQ", m: cur.mQ, mPre: cur.mQpre, benchShort:cur.qShort, benchTax: cur.qFinalPre - cur.mQ.finalValue });
    if (compare.tqqq) cols.push({ name: "TQQQ", m: cur.mT, mPre: cur.mTpre, benchShort:cur.tShort, benchTax: cur.tFinalPre - cur.mT.finalValue });
    if(cur.inverse) cols.push({name:"SQQQ",color:"#ea580c",...cur.inverse});
    let head = `<thead><tr><th>Metric</th>${cols.map(c => `<th>${c.color ? `<span style="display:inline-block;width:9px;height:9px;border-radius:2px;background:${c.color};margin-right:4px"></span>` : ""}${c.name}</th>`).join("")}</tr></thead>`;
    let body = "<tbody>";
    for (const [key, label, kind, dir] of METRICS) {
      const vals = cols.map(c => c.m[key]);
      let best = null, worst = null;
      if (dir !== 0) {
        const valid = vals.map((v, i) => [v, i]).filter(([v]) => v != null && !isNaN(v));
        if (valid.length > 1) {
          const scored = valid.map(([v, i]) => [(key === "maxDD" || key === "var95" || key === "cvar95") ? v : v * dir, i]);
          best = scored.reduce((a, b) => b[0] > a[0] ? b : a)[1];
          worst = scored.reduce((a, b) => b[0] < a[0] ? b : a)[1];
        }
      }
      body += `<tr><td class="metric-name">${label}</td>` + vals.map((v, i) => `<td class="${i === best ? "cell-best" : i === worst ? "cell-worst" : ""}">${fmtMetric(kind, v)}</td>`).join("") + "</tr>";
    }
    const exRow = (label, fn, sub) => { body += `<tr><td class="metric-name">${label}${sub ? `<small>${sub}</small>` : ""}</td>` + cols.map(fn).join("") + "</tr>"; };
    if (taxable) {
      exRow("Pretax CAGR", c => `<td>${pct(c.mPre.cagr)}</td>`, "before taxes");
      exRow("Taxes paid at year-end", c => `<td>${c.strat ? moneyShort(c.tax.paid) : "&mdash;"}</td>`);
    exRow("Outstanding tax accrual", c => `<td>${c.strat ? moneyShort(c.tax.accrued) : "&mdash;"}</td>`);
    exRow("Total tax including accrual", c => `<td>${c.strat ? moneyShort(c.tax.total) : (c.benchTax != null ? moneyShort(c.benchTax) : "&mdash;")}</td>`);
      exRow("% gains short-term", c => `<td>${c.strat ? pct(c.tax.pctShortTerm) : c.benchShort == null ? "&mdash;" : pct(c.benchShort)}</td>`, "leveraged-ETF tax penalty");
    }
    exRow("Avg SQQQ / TLT / BIL hedge", c => `<td>${c.st ? (c.st.avgSqqq * 100).toFixed(1) + "% / " + (c.st.avgTlt * 100).toFixed(1) + "% / " + (c.st.avgBil * 100).toFixed(1) + "%" : "&mdash;"}</td>`, "strategy only");
    exRow("% time hedged", c => `<td>${c.st ? (c.st.pctHedged * 100).toFixed(0) + "%" : "&mdash;"}</td>`);
    exRow("Evaluations", c => `<td>${c.st ? c.st.evaluations : "&mdash;"}</td>`);
    exRow("Income purchases / cost (simulated only)", c => `<td>${c.st ? c.st.sweepCount+" / "+moneyShort(c.st.sweepCost) : "&mdash;"}</td>`);
    exRow("Rebalances / total trading cost", c => `<td>${c.st ? c.st.rebalCount + " / " + moneyShort(c.st.costSum) : "&mdash;"}</td>`);
    body += "</tbody>";
    $("cmpTable").innerHTML = head + body;
    const tn = $("taxNote");
    if (tn) {
      if (taxable) { tn.style.display = ""; tn.innerHTML = `Showing <b>after-tax</b> results for a <b>taxable</b> account (ST ${lastRun.p.stRate}%, LT ${lastRun.p.ltRate}%, income ${lastRun.p.incomeRate}%). Benchmarks are taxed as a single buy-and-hold lot (short-term until held a year, long-term after), so they stay far more tax-efficient than a frequently-rebalanced strategy. Switch <b>Account type</b> to tax-advantaged for pretax.`; }
      else tn.style.display = "none";
    }
  }
  function renderCompareSel() {
    const { versionRuns } = lastRun;
    const cb = (id, label, checked, color) => `<label style="display:inline-flex;align-items:center;gap:4px;margin-right:12px"><input type="checkbox" data-cmp="${id}" ${checked ? "checked" : ""}>${color ? `<span style="display:inline-block;width:9px;height:9px;border-radius:2px;background:${color}"></span>` : ""}${label}</label>`;
    let html = "<b>Compare:</b> ";
    versionRuns.filter(vr=>!candidates.includes(vr.v)).forEach(vr => { html += cb("ver:" + vr.v.id, vr.v.name, compare.ver[vr.v.id] !== false, vr.v.color); });
    html += cb("qqq", "QQQ", compare.qqq) + cb("tqqq", "TQQQ", compare.tqqq) + cb("sqqq", "SQQQ", compare.sqqq!==false, "#ea580c");
    $("compareSel").innerHTML = html;
    document.querySelectorAll("[data-cmp]").forEach(el => el.onchange = () => {
      const id = el.dataset.cmp;
      if (id === "qqq") compare.qqq = el.checked;
      else if (id === "tqqq") compare.tqqq = el.checked;
      else if (id === "sqqq") compare.sqqq = el.checked;
      else if (id.startsWith("ver:")) compare.ver[id.slice(4)] = el.checked;
      persist(); run();
    });
  }
  function renderSignal(p) {
    const ind = lastRun.cur.bt.ind;
    const i = D.dates.length - 1;
    const tw = E.targetWeights(i, ind, D, p);
    const [state, color] = stateForScore(tw.h);
    const aLab = ALABEL(p.anchorKey);
    $("sigState").innerHTML = `<span class="dot" style="background:${color}"></span>${tw.whip ? "Whipsaw &rarr; TLT" : state}`;
    $("sigScore").textContent = tw.h.toFixed(2);
    $("signalAsOf").textContent = "(as of " + D.dates[i] + ")";
    const segs = [["TQQQ", tw.tqqq, "#2563eb"], ["SQQQ", tw.sqqq, "#dc2626"], ["TLT", tw.tlt, "#7c3aed"], ["BIL", tw.bil, "#0d9488"], [aLab, tw.jepq, "#16a34a"]].filter(s => s[1] > 0.001);
    $("sigAlloc").innerHTML = segs.map(([n, w, c]) => `<span style="width:${(w * 100).toFixed(1)}%;background:${c}">${w >= 0.08 ? n + " " + (w * 100).toFixed(0) + "%" : ""}</span>`).join("");
    const parts = [`Trend ${tw.below ? "below" : "above"} ${p.smaWindow}d${p.trendBuffer > 0 ? " (" + p.trendBuffer + "% buffer)" : ""}`, `vol ${tw.vol == null ? "?" : tw.vol.toFixed(0)}%`, `RSI ${tw.rsi == null ? "?" : tw.rsi.toFixed(0)}`, `ADX ${tw.adx == null ? "?" : tw.adx.toFixed(0)}`, `ER ${tw.er == null ? "?" : tw.er.toFixed(2)}`, `VIX ${tw.vix == null ? "?" : tw.vix.toFixed(0)}`];
    if (tw.whip) parts.push("<b>whipsaw&rarr;TLT</b>");
    if (tw.safety) parts.push("<b>VIX safety&rarr;TLT</b>");
    if (tw.cashHedge) parts.push("<b>QQQ above 200d: hedge in T-bills</b>");
    if (tw.vetoed) parts.push("<b>oversold veto</b>");
    $("sigBreak").innerHTML = segs.map(([n, w, c]) => `<span style="color:${c};font-weight:700">${n} ${(w * 100).toFixed(0)}%</span>`).join(" &middot; ") + " &nbsp;|&nbsp; " + parts.join(" &middot; ");
    const delta=E.targetChange(E.targetWeights(i-1,ind,D,p),tw,p);
    let note="Target change since prior close "+pct(delta.drift)+" · Alert threshold "+pct(delta.threshold);
    if(snapshot && snapshot.equity>0 && Array.isArray(snapshot.positions)){
      const held=Object.fromEntries(snapshot.positions.map(x=>[x.symbol,x.market_value/snapshot.equity]));
      const drift=E.weightDrift(held,{TQQQ:tw.tqqq,SQQQ:tw.sqqq,TLT:tw.tlt,BIL:tw.bil,[aLab]:tw.jepq});
      note+=" · Holdings vs preview "+pct(drift)+" as of "+snapshot.time;
    }else note+=" · Holdings drift unavailable";
    $("sigRebal").textContent=note;
  }

  function renderVersionChips() {
    $("versionChips").innerHTML = (versions.length ? "" : `<span class="hint">No saved versions yet — tweak the strategy and click "Save as new". Click a saved chip to load &amp; edit it.</span>`) +
      versions.map(v => `<span class="chip" style="${editingVersionId === v.id ? "outline:2px solid " + v.color : ""}"><span class="sw" style="background:${v.color}"></span><span data-load="${v.id}" style="cursor:pointer" title="load &amp; edit">${v.name}</span><button data-del="${v.id}" title="remove">&times;</button></span>`).join("") +
      (storageBlocked ? `<span class="hint" style="display:block;margin-top:8px;color:var(--amber)">Browser storage is blocked in this view, so saved versions won't survive a reload. Use &ldquo;Export all (.json)&rdquo; to keep them, then &ldquo;Import&rdquo; on the hosted site.</span>` : "");
    document.querySelectorAll("[data-load]").forEach(el => el.onclick = () => loadVersion(el.dataset.load));
    document.querySelectorAll("[data-del]").forEach(b => b.onclick = () => {
      versions = versions.filter(v => v.id !== b.dataset.del);
      delete compare.ver[b.dataset.del];
      if (editingVersionId === b.dataset.del) { editingVersionId = null; $("btnUpdate").style.display = "none"; }
      versionsChanged();
    });
    renderDashDefault();
    const pas = $("paperActiveSel");
    if (pas) renderPaperActiveSel();
    renderAlertStratList();
  }
  function loadVersion(id) {
    const v = versions.find(x => x.id === id); if (!v) return;
    params = { ...DEFAULTS, ...structuredClone(v.params) }; prevAnchor = params.anchorKey; editingVersionId = id;
    buildControls(); updateSummary(); persist(); run();
    $("btnUpdate").style.display = ""; $("btnUpdate").textContent = "Update “" + v.name + "”";
    setNL(`Loaded "${v.name}" into the controls — edit and click "Update" to save changes, or "Save as new".`);
  }
  let alignmentTimer;
  function refreshAlignment(){
    checkAlignment?.preview();
    clearTimeout(alignmentTimer);
    alignmentTimer=setTimeout(()=>checkAlignment?.(),200);
  }
  function versionsChanged(){ persist(); backup?.change(); run(); refreshAlignment(); }
  function saveVersion() {
    const n = versions.length + 1;
    const name = prompt("Name this version:", "v" + n) || ("v" + n);
    const id = "v" + Date.now();
    versions.push({ id, name, color: PALETTE[(versions.length + 1) % PALETTE.length], params: readParams() });
    compare.ver[id] = true; editingVersionId = id;
    $("btnUpdate").style.display = ""; $("btnUpdate").textContent = "Update “" + name + "”";
    versionsChanged();
  }
  function updateVersion() {
    const v = versions.find(x => x.id === editingVersionId); if (!v) return;
    v.params = readParams(); versionsChanged(); setNL(`Updated "${v.name}".`);
  }

  function persist() {
    if (backup?.stale()||settingsProblem(readParams())) return;
    ownerPanel?.schedule();
    try { localStorage.setItem("lrs_state_v4", JSON.stringify({ params: readParams(), versions, compare, editingVersionId })); } catch (e) { storageBlocked = true; }
  }
  function restore() {
    try { localStorage.setItem("lrs_probe", "1"); localStorage.removeItem("lrs_probe"); } catch (e) { storageBlocked = true; }
    try {
      let s = JSON.parse(localStorage.getItem("lrs_state_v4"));
      let migrated = false;
      if (!s) { for (const k of ["lrs_state_v3", "lrs_state_v2"]) { const o = JSON.parse(localStorage.getItem(k)); if (o && (o.params || (o.versions && o.versions.length))) { s = o; migrated = true; break; } } }
      if (!s) {
        freshBrowser = true;
        const seed = /*__VERSIONS__*/[];
        if (seed.length) {
          s = { versions: seed.map(v => ({ ...v, params: { ...DEFAULTS, ...v.params } })) };
          migrated = true;
        }
      }
      if (s) {
        if (s.params) params = { ...DEFAULTS, ...s.params };
        prevAnchor = params.anchorKey; versions = s.versions || []; compare = s.compare || compare; editingVersionId = s.editingVersionId || null;
        if (migrated) try { localStorage.setItem("lrs_state_v4", JSON.stringify({ params, versions, compare, editingVersionId })); } catch (e) {}
      }
      const dv = localStorage.getItem("lrs_default_version");
      if (dv && dv !== "__current") { const v = versions.find(x => x.id === dv); if (v) { params = { ...DEFAULTS, ...structuredClone(v.params) }; prevAnchor = params.anchorKey; } }
    } catch (e) {}
  }
  function exportVersions() {
    const blob = new Blob([JSON.stringify({ versions, params: readParams(), savedAt: new Date().toISOString() }, null, 2)], { type: "application/json" });
    const a = document.createElement("a"); a.href = URL.createObjectURL(blob); a.download = "strategy_versions.json"; a.click();
    setNL(versions.length + " version(s) exported. Import this file on the other dashboard (e.g. the hosted site) to carry them over.");
  }
  function importFile(ev) {
    const f = ev.target.files && ev.target.files[0]; if (!f) return;
    const rd = new FileReader();
    rd.onload = () => {
      let obj = null; const text = rd.result;
      try { obj = JSON.parse(text); } catch (_) { const m = text.match(/```json\s*([\s\S]*?)```/); if (m) { try { obj = JSON.parse(m[1]); } catch (e) {} } }
      if (!obj) { setNL("Couldn't read a strategy from that file.", true); return; }
      let incoming = obj.versions || (Array.isArray(obj) ? obj : (obj.params ? [obj] : (obj.enginePct != null ? [{ name: f.name.replace(/\.[^.]+$/, ""), params: obj }] : [])));
      if(!Array.isArray(incoming)||incoming.some(v=>!v?.params||settingsProblem({...DEFAULTS,...v.params})))return setNL("Invalid strategy settings. No versions imported.",true);
      let n = 0;
      incoming.forEach(v => { if (v && v.params) { const id = "v" + Date.now() + "_" + (n++); versions.push({ id, name: v.name || ("import" + n), color: v.color || PALETTE[versions.length % PALETTE.length], params: { ...DEFAULTS, ...v.params } }); compare.ver[id] = true; } });
      if (n) { versionsChanged(); setNL("Imported " + n + " version(s)."); } else setNL("No strategy versions found in that file.", true);
    };
    rd.readAsText(f); ev.target.value = "";
  }
  const taxMethod="First-in, first-out lots with daily tax accrual and year-end settlement.";
  function reportRows(p) {
    return [
      ["Backtest window", p.startDate + " to " + p.endDate],
      ["Starting capital", "$" + (+p.initialCapital).toLocaleString()],
      ["Engine / anchor", p.enginePct + "% TQQQ-SQQQ / " + (100 - p.enginePct) + "% " + ALABEL(p.anchorKey) + " (yield " + p.anchorYield + "%)"],
      ["Rebalance", p.rebalance + ", " + (p.executeTiming === "sameClose" ? "same day, ~15 min before close (backtest fills: " + p.closeFill + ")" : "next session's open") + (p.rebalance === "signal" ? ", band " + p.rebalanceBand + "%" : "")],
      ["Trend / vol / RSI", "SMA " + p.smaWindow + "d" + (p.trendBuffer > 0 ? " with " + p.trendBuffer + "% buffer" : "") + "; vol>" + p.volThresh + "% (win " + p.volWindow + "); RSI(" + p.rsiWindow + ") OB " + p.rsiOverheat + "/OS " + p.rsiOversold],
      ["Hedge weights", "trend " + p.wTrend + ", vol " + p.wVol + ", OB " + p.wRsiHot + ", OS " + p.wRsiCold],
      ["Whipsaw filter", p.whipsaw ? "ON (" + p.whipsawDetector + "; ADX<" + p.adxThresh + ", ER<" + p.erThresh + ")" : "off"],
      ["VIX safety / veto", (p.safetySwitch ? "VIX>" + p.vixThresh + " to TLT" : "off") + " / " + (p.vetoRsiOversold ? "oversold veto on" : "off")],
      ["Bear-market target filter", p.bearShortOnly ? "ON (SQQQ below the QQQ 200-day average, else BIL. No forced exit between rebalances.)" : "off"],
      ["Anchor income", p.jepqRouteIncome ? "swept into TQQQ" : "kept in anchor"],
      ["Tax method",p.accountType==="taxable"?taxMethod:"No tax modeled"],
      ["Account / taxes", p.accountType === "taxable" ? "Taxable (ST " + p.stRate + "%, LT " + p.ltRate + "%, income " + p.incomeRate + "%)" : "Tax-advantaged (no tax)"],
      ["Costs", p.tradingCostBps + " bps/rebalance" + (p.extraMgmtFeePct > 0 ? ", " + p.extraMgmtFeePct + "%/yr fee" : "")]
    ];
  }
  function metricRows() {
    if (!lastRun) return [];
    const m = lastRun.cur.m, taxable = lastRun.cur.taxable;
    const rows = [
      ["CAGR" + (taxable ? " (after-tax)" : ""), pct(m.cagr)],
      ["Final value", money(m.finalValue)],
      ["Total return", pct(m.totalReturn, 0)],
      ["Volatility (ann.)", pct(m.volA)],
      ["Sharpe / Sortino", num(m.sharpe) + " / " + num(m.sortino)],
      ["Max drawdown / Calmar", pct(m.maxDD) + " / " + num(m.calmar)],
      ["Beta / Alpha vs QQQ", num(m.beta) + " / " + pct(m.alpha)],
      ["Best / worst year", pct(m.bestYear) + " / " + pct(m.worstYear)]
    ];
    if (taxable) { rows.push(["Pretax CAGR / tax drag", pct(lastRun.cur.mPre.cagr) + " / " + pct(lastRun.cur.mPre.cagr - m.cagr)]); rows.push(["Paid / accrued",moneyShort(lastRun.cur.bt.tax.paid)+" / "+moneyShort(lastRun.cur.bt.tax.accrued)],["Total taxes / % short-term", moneyShort(lastRun.cur.bt.tax.total) + " / " + pct(lastRun.cur.bt.tax.pctShortTerm)]); }
    return rows;
  }
  function buildMd() {
    const p = lastRun.p, sum = ($("summary").textContent || "").trim();
    const tbl = rows => rows.map(r => "| " + r[0] + " | " + r[1] + " |").join("\n");
    return "# Leveraged Rotation Strategy - configuration\n\n_Generated " + new Date().toLocaleString() + " from the dashboard._\n\n## Plain-English rules\n\n" + sum +
      "\n\n## Parameters\n\n| Setting | Value |\n|---|---|\n" + tbl(reportRows(p)) +
      "\n\n## Backtest results (" + p.startDate + " to " + p.endDate + ")\n\n| Metric | Value |\n|---|---|\n" + tbl(metricRows()) +
      "\n\n> Anchors before launch use a calibrated proxy. Taxes are modeled using first-in, first-out lots. Educational backtest - not investment advice.\n\n<!-- machine-readable; do not edit -->\n```json\n" + JSON.stringify(p) + "\n```\n";
  }
  function exportMarkdown() {
    const blob = new Blob([buildMd()], { type: "text/markdown" });
    const a = document.createElement("a"); a.href = URL.createObjectURL(blob); a.download = "strategy.md"; a.click();
    setNL("Exported strategy.md - human-readable and re-importable.");
  }
  function savePDF() {
    const w = window.open("", "_blank"); if (!w) { setNL("Pop-up blocked - allow pop-ups to save as PDF.", true); return; }
    const p = lastRun.p;
    const tbl = rows => "<table>" + rows.map(r => "<tr><td><b>" + r[0] + "</b></td><td>" + r[1] + "</td></tr>").join("") + "</table>";
    const html = "<h1>Leveraged Rotation Strategy</h1><p style='color:#666'>Generated " + new Date().toLocaleString() + "</p>" +
      "<h2>Plain-English rules</h2><p>" + ($("summary").innerHTML || "") + "</p>" +
      "<h2>Parameters</h2>" + tbl(reportRows(p)) +
      "<h2>Backtest results (" + p.startDate + " to " + p.endDate + ")</h2>" + tbl(metricRows()) +
      "<p style='color:#666;font-size:11px'>Anchors before launch use a calibrated proxy. Taxes are modeled. Educational - not investment advice.</p>";
    w.document.write("<html><head><title>Strategy</title><style>body{font:13px/1.6 -apple-system,Segoe UI,Arial;max-width:760px;margin:24px auto;padding:0 16px;color:#161a22}h1{font-size:20px;margin:0}h2{font-size:14px;margin:16px 0 6px}table{border-collapse:collapse;width:100%}td{border:1px solid #e3e8ef;padding:5px 9px;font-size:12px;vertical-align:top}</style></head><body>" + html + "<scr" + "ipt>setTimeout(function(){window.print();},350);</scr" + "ipt></body></html>");
    w.document.close(); setNL("Opened a printable view - choose 'Save as PDF' in the print dialog.");
  }
  function exportConfig(p, label) {
    p = (p && p.enginePct != null) ? p : readParams();
    const nm = label || prompt("Name this default strategy (appears in alerts):", "My strategy") || "My strategy";
    const named = { ...p, name: nm };
    const blob = new Blob([JSON.stringify(named, null, 2)], { type: "application/json" });
    const a = document.createElement("a"); a.href = URL.createObjectURL(blob); a.download = "strategy_config.json"; a.click();
    setNL('Exported "' + nm + '" as strategy_config.json — commit it as alerts/strategy_config.json. It becomes the default the alerts & paper rebalance fall back to, and its name now shows in the alerts.');
  }
  function cfgVerOptions() { return ['<option value="__current">Current controls (preview until published)</option>'].concat(versions.map(v => `<option value="${v.id}">${v.name}</option>`)).join(""); }
  function renderDashDefault() {
    const sel = $("cfgVerSel"); if (!sel) return;
    let keep = sel.value; if (!keep) { try { keep = localStorage.getItem("lrs_default_version") || "__current"; } catch (e) { keep = "__current"; } }
    sel.innerHTML = cfgVerOptions();
    sel.value = [...sel.options].some(o => o.value === keep) ? keep : "__current";
    if (!sel.onchange) sel.onchange = () => { try { localStorage.setItem("lrs_default_version", sel.value); } catch (e) {} if (sel.value !== "__current") loadVersion(sel.value); };
  }
  function renderAlerts() {
    $("alertsHost").innerHTML =
      `<div class="callout">The dashboard runs <b>inside a sandbox</b> and cannot send messages itself. Live alerts run in your <b>Cloudflare Worker</b> every weekday after the close (5:30 PM EDT / 4:30 PM EST), using this exact signal logic, and message you only when a strategy's target allocation changes &mdash; Telegram instantly, email via the GitHub notifier.</div>
      <div class="two-col"><div><b>One-time setup</b>
      <ol style="margin:6px 0 0;padding-left:18px;line-height:1.7">
        <li>Push this folder to a GitHub repo.</li>
        <li>Settings &rarr; Secrets &rarr; Actions: add <code>TELEGRAM_BOT_TOKEN</code>, <code>TELEGRAM_CHAT_ID</code>, <code>SMTP_USER</code>, <code>SMTP_PASS</code>, <code>ALERT_TO</code>.</li>
        <li>Enable Actions and (optionally) GitHub Pages.</li></ol></div>
      <div><b>What an alert looks like</b>
      <pre>ROTATION — REBALANCE
State: Weakness (score 0.30)
TQQQ 55% | SQQQ 15% | JEPQ 30%
(was TQQQ 70% | JEPQ 30%)</pre>
      </div></div><div style="margin-top:12px"><b>Monitor multiple strategies (tagged alerts)</b><div id="alertStratList" style="margin-top:6px"></div><div class="nl-status" id="alertCfgStatus" style="min-height:14px;margin-top:4px"></div><div class="hint" style="margin-top:4px">Ticking auto-saves your selection to the Worker — alerts pick these up automatically, no commit needed (requires the Worker connected in the Paper section). Each sends its own name-tagged alert when its allocation changes.</div><button class="btn" id="applyAlertList">Publish selected alerts</button> <button class="btn" id="btnExportStrats" style="margin-top:6px">Export strategies.json (manual fallback)</button></div>`;
    renderAlertStratList();
    $("applyAlertList").onclick=pushAlertStrategies;
    $("btnExportStrats").onclick = exportStrategies;
  }
  function alertSel() { try { return JSON.parse(localStorage.getItem("lrs_alert_sel")) || {}; } catch (e) { return {}; } }
  function saveAlertSel(s) { try { localStorage.setItem("lrs_alert_sel", JSON.stringify(s)); } catch (e) {} }
  function renderAlertStratList() {
    const host = $("alertStratList"); if (!host) return;
    if (!versions.length) { host.innerHTML = "<span class='hint'>No saved versions yet — save a strategy (“Save as new”) to monitor several at once.</span>"; return; }
    const sel = alertSel();
    host.innerHTML = versions.map(v => "<label style='display:flex;gap:8px;align-items:center;margin:4px 0;font-size:12.5px;cursor:pointer'><input type='checkbox' data-alert='" + v.id + "'" + (sel[v.id] !== false ? " checked" : "") + "> <span class='sw' style='display:inline-block;width:10px;height:10px;border-radius:3px;background:" + v.color + "'></span> " + v.name + "</label>").join("");
    host.querySelectorAll("[data-alert]").forEach(c => c.onchange = () => { const s = alertSel(); s[c.dataset.alert] = c.checked; saveAlertSel(s); pushAlertStrategies(); });
  }
  function exportStrategies() {
    const sel = alertSel();
    const chosen = versions.filter(v => sel[v.id] !== false);
    if (!chosen.length) { setNL("Tick at least one saved version to monitor.", true); return; }
    if(chosen.some(v=>settingsProblem({...DEFAULTS,...v.params})))return setNL("Invalid alert settings.",true);
    const arr = chosen.map(v => ({ id:v.id, name: v.name, alert: true, params: { ...DEFAULTS, ...v.params } }));
    const blob = new Blob([JSON.stringify(arr, null, 2)], { type: "application/json" });
    const a = document.createElement("a"); a.href = URL.createObjectURL(blob); a.download = "strategies.json"; a.click();
    setNL("Exported strategies.json with " + arr.length + " strategy(ies): " + arr.map(s => s.name).join(", ") + ". Commit it as alerts/strategies.json — each gets its own name-tagged alert.");
  }
  async function pushAlertStrategies() {
    if(settingsProblem(readParams()))return;
    const st = $("alertCfgStatus");
    const sel = alertSel();
    const chosen = versions.filter(v => sel[v.id] !== false).map(v => ({ id:v.id, name: v.name, alert: true, params: { ...DEFAULTS, ...v.params } }));
    if(chosen.some(v=>settingsProblem(v.params)))return setNL("Correct invalid version settings before publishing.",true);
    if (!paperCfg.url) { if (st) { st.innerHTML = "Selected on this device. Connect your Worker in the Paper section to auto-apply (or use Export below)."; st.style.color = "var(--amber)"; } return; }
    if (st) { st.innerHTML = "Saving to Worker&hellip;"; st.style.color = "var(--muted)"; }
    try { await paperFetch("/config", { method: "POST", body: JSON.stringify({ alertStrategies: chosen }) }); alertDifference(); }
    catch (e) { if (st) { st.innerHTML = "Couldn't save to Worker: " + e.message + " — use Export below as a fallback."; st.style.color = "var(--red)"; } }
  }
  let paperCfg = { url: "", token: "" }, paperChart = null, workerActive = null, workerActiveSince = null;   // workerActive: the Worker's active strategy (source of truth); workerActiveSince: when it became active
  function loadPaperCfg() { try { const c = JSON.parse(localStorage.getItem("lrs_paper")); if (c) paperCfg = c; } catch (e) {} }
  function savePaperCfg() { try { localStorage.setItem("lrs_paper", JSON.stringify({url:paperCfg.url, activeId:paperCfg.activeId})); } catch (e) {} }
  function ownerSession() { return paperCfg.url === StrategyBackup.worker && ownerPanel?.session(); }
  function targetsForParams(p) {
    const run = buildRun(p); if (run.error) return [];
    const tw = E.targetWeights(D.dates.length - 1, run.bt.ind, D, p);
    return [["TQQQ", tw.tqqq], ["SQQQ", tw.sqqq], ["TLT", tw.tlt], ["BIL", tw.bil], [ALABEL(p.anchorKey), tw.jepq]].filter(x => x[1] > 0).map(x => ({ symbol: x[0], weight: x[1] }));
  }
  function currentTargets() { return lastRun ? targetsForParams(readParams()) : []; }
  let revision=null, snapshot=null;
  function localSelection(){
    const id=paperCfg.activeId || $("paperActiveSel")?.value;
    if(!id||id==="__worker")return workerActive;
    if(id==="__current")return {name:"Current controls",params:readParams()};
    return versions.find(x=>x.id===id);
  }
  function discrepancy(){
    const a=localSelection();
    if(!workerActive)return "";
    if(!a)return "Local selection missing. Review the active strategy.";
    const full=x=>({...DEFAULTS,...x.params}), want=full(workerActive);   // settings missing on either side count as their defaults
    const differs=b=>!b||b.name!==workerActive.name||Object.keys(want).some(k=>!["startDate","endDate"].includes(k)&&JSON.stringify(full(b)[k])!==JSON.stringify(want[k]));
    if(differs(a))return "Local selection differs from the Worker. Review before submitting.";
    const remote=backup?.remote?.();
    const saved=a.id?versions.find(x=>x.id===a.id):versions.find(x=>x.name===a.name);
    if(a.id&&!saved)return "Worker version missing locally.";
    if(saved&&differs(saved))return "Local saved version differs from Worker.";
    if(saved&&remote&&differs(remote.find(x=>x.id===saved.id)))return "GitHub version missing or different from Worker.";
    return "";
  }
  let publishedAlerts=null;
  function alertDifference(){
    if(!publishedAlerts)return "";
    const selected=versions.filter(v=>alertSel()[v.id]!==false);
    const actual=publishedAlerts.length?publishedAlerts:workerActive&&selected.length?[workerActive]:[];
    const matches=(v,r)=>{
      if(!r?.params||v.name!==r.name||(r.id?v.id!==r.id:selected.filter(x=>x.name===v.name).length!==1))return false;
      const a={...DEFAULTS,...v.params},b={...DEFAULTS,...r.params};
      return Object.keys(a).every(k=>["startDate","endDate"].includes(k)||JSON.stringify(a[k])===JSON.stringify(b[k]));
    };
    const mismatch=actual.length!==selected.length||selected.some(v=>!actual.some(r=>matches(v,r)));
    const status=$("alertCfgStatus");
    const warning="Local alert selections differ from live subscriptions. Review and publish selected alerts.";
    if(status){
      status.textContent=mismatch?warning:publishedAlerts.length?"Published alerts verified.":"Alerts follow the active Worker strategy.";
      status.style.color=mismatch?"var(--amber)":"var(--green)";
    }
    return mismatch?warning:"";
  }
  function acceptConfig(cfg){
    if(revision!=null&&cfg.revision<revision)return cfg;
    revision=cfg.revision;
    workerActive=cfg.activeStrategy||null;
    publishedAlerts=Array.isArray(cfg.alertStrategies)?cfg.alertStrategies.filter(x=>x?.alert!==false):[];
    workerActiveSince=cfg.activeSince||null;
    renderPaperActiveSel();
    return cfg;
  }
  function paperActiveParams(){
    return workerActive&&{name:workerActive.name,params:{...DEFAULTS,...workerActive.params,endDate:D.dates.at(-1)}};
  }
  let marketData=null, marketRequest=0, paperLog=null, savingStrategy=false, submitting=false;
  function marketState(){
    return StrategyBackup.marketView(marketData,D.dates.at(-1),workerActive,workerActiveSince,paperLog);
  }
  function connectedPaper(){return !!(paperCfg.url && (paperCfg.token||ownerSession()));}
  function draftSelection(){
    const a=localSelection();
    return $("paperActiveSel").value!=="__worker" && !!a && (!workerActive || a.id!==workerActive.id ||
      a.name!==workerActive.name || Object.keys({...DEFAULTS,...a.params,...workerActive.params}).some(k=>
       !["startDate","endDate"].includes(k) && JSON.stringify(a.params[k]??DEFAULTS[k])!==JSON.stringify(workerActive.params[k]??DEFAULTS[k])));
  }
  function renderPaperState(){
    if(!$("btnPaperSave"))return;
    const connected=connectedPaper(), state=marketState(), a=localSelection(),draft=draftSelection();
    $("paperConfirmed").textContent=connected&&workerActive?"Confirmed on Worker · "+workerActive.name:"No confirmed Worker strategy";
    $("paperPending").textContent=!a?"Select an available strategy.":draft?"Unsaved selection · "+a.name+" · Save to change scheduled trading.":connected?state.pending:"";
    $("paperMarket").textContent=connected?state.market:"Connect for live market status";
    $("paperNext").textContent=connected?state.next:"";
    const blocked=!connected?"Sign in or connect to the Worker.":state.reason||
      (!workerActive?"Verify a Worker strategy first.":draft?"Save your selection before rebalancing.":discrepancy());
    $("paperBlock").textContent=blocked;
    const busy=savingStrategy||submitting||$("paperActiveSel").disabled;
    $("btnPaperExec").disabled=!!blocked||!lastRun||busy;
    $("btnPaperSave").disabled=!draft||!connected||revision==null||busy;
  }
  async function refreshMarket(){
    const ticket=++marketRequest;
    let value=null;
    if(connectedPaper())try{
      value=await workerRequest("/market-session",{cache:"no-store",signal:AbortSignal.timeout(10000)});
    }catch{}
    if(ticket!==marketRequest)return false;
    marketData=value;renderPaperState();
    return !marketState().reason;
  }
  async function pushActiveStrategy() {
    if($("btnPaperSave").disabled||!connectedPaper())return;
    const a=localSelection();
    if(!a||!draftSelection())return;
    const issue=settingsProblem({...DEFAULTS,...a.params});
    if(issue)return setPaperStatus(issue,true);
    savingStrategy=true;renderPaperState();
    try {
      await paperFetch("/config",{method:"POST",body:JSON.stringify({activeStrategy:{id:a.id,name:a.name,params:a.params}})});
      setPaperStatus("Active strategy saved to Worker. No manual orders submitted.");
    }catch(e){
      setPaperStatus("Save not confirmed. "+e.message,true);
      await checkAlignment();
    }finally{savingStrategy=false;renderPaperState();}
  }
  let checkAlignment, refreshDelivery;
  async function paperFetch(path, opts) {
    if (path === "/config") return checkAlignment(opts ? async () => {
      const result=await workerRequest(path,{...opts,body:JSON.stringify({...JSON.parse(opts.body),revision})});
      acceptConfig(result.cfg); return result;
    } : undefined);
    return workerRequest(path, opts);
  }
  async function workerRequest(path, opts) {
    if (!paperCfg.url) throw new Error("Set your worker URL first.");
    const o = opts || {}; o.headers = Object.assign({ "content-type": "application/json" }, o.headers || {});
    if (ownerSession()) o.headers["x-dashboard-session"] = ownerSession();
    else if (paperCfg.token) o.headers["x-access-token"] = paperCfg.token;
    o.redirect = "error";
    const r = await fetch(paperCfg.url.replace(/\/$/, "") + path, o);
    if (r.status === 403 && o.headers["x-dashboard-session"]) { ShadowTracker.accountHistory(); ownerPanel.expired(); }
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(j.error || ("HTTP " + r.status));
    return j;
  }
  function setPaperStatus(msg, warn) { const e = $("paperStatus"); if (e) { e.innerHTML = msg; e.style.color = warn ? "var(--red)" : "var(--muted)"; } }
  let accountGeneration=0, recoverySignature=null;
  async function paperConnect(background=false) {
    const generation=++accountGeneration;
    setPaperStatus("Connecting&hellip;");
    try {
      snapshot=null;
      ShadowTracker.accountHistory();
      if(lastRun)renderSignal(lastRun.p);
      const d = await paperFetch("/account");
      if(generation!==accountGeneration)return false;
      const stamp=new Date().toLocaleString();
      let div = null;   // dividends paid (Yahoo) vs credited (Alpaca), since the account started
      try {
        const h = d.history || {}, k = (h.equity || []).findIndex(v => v > 0);
        if (k >= 0 && workerActive) {
          const since = new Date(h.timestamp[k] * 1000).toLocaleDateString("en-CA", { timeZone: "America/New_York" });
          const ak = String(paperActiveParams().params.anchorKey || "jepq").toUpperCase();
          div = await paperFetch("/dividends?since=" + since + "&symbols=" + [...new Set(["TQQQ", "SQQQ", "TLT", "QQQ", "BIL", ak])]);
        }
      } catch (e) { div = { error: e.message }; }
      let fills = null;   // every fill since the account started, for the FIFO tax estimate
      try {
        const h = d.history || {}, k = (h.equity || []).findIndex(v => v > 0);
        if (k >= 0) fills = await paperFetch('/fills');
      } catch (e) { fills = { error: e.message }; }
      if(generation!==accountGeneration)return false;
      snapshot={...d,time:stamp};
      renderPaperAccount(d,div,fills);
      ShadowTracker.accountHistory(d.history);
      if(lastRun)renderSignal(lastRun.p);
      setPaperStatus("Connected to your Alpaca paper account.");
      if(!background)await paperRuns(true);
      return true;
    }
    catch (e) {
      if(generation!==accountGeneration)return false;
      const signedOut=!ownerSession()&&(!paperCfg.token||e.message==="unauthorized")||/sign in again/i.test(e.message);
      setPaperStatus(signedOut ? (paperCfg.token&&!ownerSession() ? "The Worker rejected this access token. Check it, or sign in with your passkey." : "Signed out. Sign in with your passkey, or enter your Worker access token, then click Save &amp; connect.")
        : "Account refresh failed: "+String(e.message||e).replace(/[&<>]/g,c=>({"&":"&amp;","<":"&lt;",">":"&gt;"})[c])+". Previous values may be stale.",true);
      return false;
    }
  }
  async function paperExecute() {
    if($("btnPaperExec").disabled||submitting)return;
    submitting=true;renderPaperState();
    try{
      if(!await refreshMarket())return setPaperStatus(marketState().reason,true);
      await submitConfirmedStrategy();
    }finally{submitting=false;renderPaperState();}
  }
  async function submitConfirmedStrategy() {
    if(!lastRun||!await checkAlignment()||!workerActive||draftSelection()||discrepancy())return setPaperStatus(discrepancy()||"Verify the Worker strategy first.",true);
    const active = paperActiveParams();
    const targets = targetsForParams(active.params);
    if (!targets.length) { setPaperStatus("Run a backtest first.", true); return; }
    if (!window.confirm("Rebalance your Alpaca PAPER account to “" + active.name + "”: " + targets.map(t => t.symbol + " " + Math.round(t.weight * 100) + "%").join(", ") + " ?")) return;
    const confirmedRevision=revision;
    if(!await refreshMarket()||revision!==confirmedRevision||draftSelection())return setPaperStatus(marketState().reason||"Strategy changed. Review before submitting.",true);
    setPaperStatus("Submitting orders&hellip;");
    try {
      const r = await paperFetch("/rebalance", { method: "POST", body: JSON.stringify({ targets, revision, asOf:D.dates.at(-1) }) });
      if (r.skipped) { setPaperStatus("Already within the " + Math.round((r.band || 0) * 100) + "% band (drift " + (Math.round((r.drift || 0) * 1000) / 10) + "%) — no orders placed.", false); renderPaperResult({ results: [] }); return; }
      setPaperStatus("Broker status — "+r.status,!["balanced","filled"].includes(r.status));
      renderPaperResult(r);
      setTimeout(paperConnect, 1500);
    } catch (e) { setPaperStatus("Rebalance failed: " + e.message, true); renderPaperResult({ results: [{ symbol: "(request)", error: e.message, ok: false }] }); }
  }
  function renderPaperResult(r) {
    const host = $("paperResult"); if (!host) return;
    const res = r.results || [];
    if (!res.length) { host.innerHTML = ""; return; }
    const rows = res.map(x => "<tr><td style='text-align:left'>" + (x.symbol || "") + "</td><td style='text-align:left'>" + (x.action || x.side || "") + "</td><td>" + (x.notional != null ? money(x.notional) : "&mdash;") + "</td><td style='font-weight:700;color:" + (x.status==="filled" ? "var(--green)" : "var(--red)") + "'>" + (x.status || "unverified") + "</td><td style='text-align:left;color:var(--red)'>" + (x.error || "") + "</td></tr>").join("");
    host.innerHTML = "<div class='callout" + (res.some(x => !x.ok) ? " warn" : "") + "' style='margin-top:10px'><b>Order results</b>" + (r.canceled ? " &middot; cancelled " + r.canceled + " stale order(s) first" : "") +
      "<div class='scroll-x' style='margin-top:6px'><table class='cmp'><thead><tr><th style='text-align:left'>Symbol</th><th style='text-align:left'>Side</th><th>Amount</th><th>Status</th><th style='text-align:left'>Detail</th></tr></thead><tbody>" + rows + "</tbody></table></div></div>";
  }
  let lastHistory;
  async function paperHistory() {
    const host = $("paperHistory"); if (!host) return;
    const btn = $("btnPaperHistory");
    if (host.innerHTML.trim()) { host.innerHTML = ""; if (btn) btn.textContent = "Trade history"; return; }
    if (btn) btn.textContent = "Hide history";
    host.innerHTML = "<div class='nl-status'>Loading trade history&hellip;</div>";
    try {
      const d = await paperFetch("/orders");
      if(!Array.isArray(d.orders))throw Error("Invalid order history");
      const rows = d.orders.map(z => {
        const amt = z.notional != null ? money(z.notional) : (z.qty ? (z.qty + " sh") : "");
        const px = z.price ? (" @ $" + (+z.price).toFixed(2)) : "";
        const when = String(z.filled || z.submitted || "").slice(0, 16).replace("T", " ");
        const col = z.side === "buy" ? "var(--green)" : "var(--red)";
        return "<tr><td style='text-align:left'>" + when + "</td><td style='text-align:left'>" + (z.symbol || "") + "</td><td style='text-align:left;color:" + col + "'>" + (z.side || "") + "</td><td>" + amt + px + "</td><td style='text-align:left'>" + (z.status || "") + "</td></tr>";
      }).join("");
      host.innerHTML = rows ? "<div class='scroll-x' style='margin-top:10px'><table class='cmp'><thead><tr><th style='text-align:left'>When (UTC)</th><th style='text-align:left'>Symbol</th><th style='text-align:left'>Side</th><th>Amount</th><th style='text-align:left'>Status</th></tr></thead><tbody>" + rows + "</tbody></table></div>" : "<div class='legend-note' style='margin-top:8px'>No orders yet.</div>";
      lastHistory={url:paperCfg.url,html:host.innerHTML,time:new Date().toLocaleString()};
    } catch {
      host.textContent="Trade history unavailable.";
      if(lastHistory?.url===paperCfg.url)host.innerHTML+=" Last verified "+lastHistory.time+lastHistory.html;
    }
  }
  // Price-only copies of the return series (for an account that isn't credited dividends): from each ex-date
  // onward the series is scaled by (1 - dividend / prior close). Signals keep using the adjusted series.
  function priceOnly(dist, anchorKey) {
    const fac = new Array(D.dates.length).fill(1), bySym = {};
    for (const x of dist) {
      if (!x.factor || !x.exDate) continue;
      const k = D.dates.findIndex(dd => dd >= x.exDate); if (k < 0) continue;
      (bySym[x.symbol] = bySym[x.symbol] || fac.slice())[k] *= x.factor;
    }
    const scale = (arr, sym) => { if (!arr || !bySym[sym]) return arr; let c = 1; return arr.map((v, k) => (c *= bySym[sym][k], v * c)); };
    const ak = String(anchorKey || "jepq"), AK = ak.toUpperCase(), anchor = (D.anchors && D.anchors[ak]) || D.jepq;
    return { tqqq_px: scale(D.tqqq, "TQQQ"), sqqq_px: scale(D.sqqq, "SQQQ"), tlt_px: scale(D.tlt, "TLT"),
             tqqq_open_px: scale(D.tqqq_open, "TQQQ"), sqqq_open_px: scale(D.sqqq_open, "SQQQ"), tlt_open_px: scale(D.tlt_open, "TLT"),
             anchor_px: scale(anchor, AK), bil_px: scale(D.anchors && D.anchors.bil, "BIL"), qqq_px: scale(D.qqq, "QQQ"), symbols: Object.keys(bySym) };
  }
  function renderPaperAccount(d, div, fills) {
    const host = $("paperAccount"); if (!host) return;
    const pl = d.last_equity ? d.equity - d.last_equity : 0, plpc = d.last_equity ? pl / d.last_equity : 0;
    const rows = (d.positions || []).map(p => "<tr><td style='text-align:left'>" + p.symbol + "</td><td>" + p.qty.toFixed(2) + "</td><td>" + money(p.market_value) + "</td><td style='color:" + (p.unrealized_pl >= 0 ? "var(--green)" : "var(--red)") + "'>" + money(p.unrealized_pl) + " (" + pct(p.unrealized_plpc) + ")</td></tr>").join("");
    host.innerHTML = "<div class='legend-note'>Account snapshot · "+snapshot.time+"</div><div class='kpis' style='grid-template-columns:repeat(3,1fr)'>" +
      "<div class='kpi'><div class='v'>" + money(d.equity) + "</div><div class='k'>Paper equity</div></div>" +
      "<div class='kpi'><div class='v' style='color:" + (pl >= 0 ? "var(--green)" : "var(--red)") + "'>" + money(pl) + "</div><div class='k'>Today's P&amp;L (" + pct(plpc) + ")</div></div>" +
      "<div class='kpi'><div class='v'>" + money(d.cash) + "</div><div class='k'>Cash</div></div></div>" +
      (rows ? "<div class='scroll-x' style='margin-top:10px'><table class='cmp'><thead><tr><th style='text-align:left'>Position</th><th>Qty</th><th>Value</th><th>Unreal. P&amp;L</th></tr></thead><tbody>" + rows + "</tbody></table></div>"
            : "<div class='legend-note' style='margin-top:8px'>No open positions yet &mdash; click Rebalance to deploy the current target allocation.</div>") +
      "<div class='chart-wrap short' style='height:200px;margin-top:10px'><canvas id='paperChart'></canvas></div>";
    if (d.history && d.history.equity && d.history.equity.length > 1) {
      // Alpaca stamps each daily point at midnight US Eastern; convert in that zone so the label is the trading day.
      const labels = d.history.timestamp.map(t => new Date(t * 1000).toLocaleDateString("en-CA", { timeZone: "America/New_York" }));
      const eq = d.history.equity;
      const datasets = [{ label: "Actual paper equity", data: eq, borderColor: cssVar("--ink"), borderWidth: 1.8, pointRadius: 0, tension: 0, fill: false }];
      // Overlays, all scaled to the account's own equity: TQQQ / QQQ buy-and-hold since the account started, and the
      // ACTIVE strategy simulated from the day it became active (at the account's equity that day), pretax, no costs,
      // with the strategy's own execution timing. Before that day the account was trading a different strategy, so
      // replaying today's strategy over the whole history would not describe this account.
      const lines = [];
      const idx = {}; D.dates.forEach((x,k)=>idx[x]=k);
      const common=(v,k)=>v>0&&idx[labels[k]]!=null;
      const i0=eq.findIndex(common), start=labels[i0], final=eq.findLastIndex(common), end=labels[final], lastA=eq[final];
      // Dividends: if Alpaca paper credited none of the distributions paid while the account existed, the benchmark
      // and simulated lines use price-only returns (what this account can actually earn). Signals are unaffected.
      let PXD = null, divLine = "";
      const comparable=div && !div.error && Array.isArray(div.distributions) && Array.isArray(div.credited)
        && div.credited.every(x=>x?.date && x.symbol && Number.isFinite(x.amount))
        && div.distributions.every(x=>!x.error && Number.isFinite(x.factor) && x.factor>0);
      if (comparable) {
        // Alpaca paper credits SOME distributions (e.g. later JEPQ payments) and not others, so match each one:
        // credited = a credit for the same symbol dated from the ex-date to 21 days after it (the pay date).
        const plus = (dd, n) => new Date(Date.parse(dd + "T12:00:00Z") + n * 864e5).toISOString().slice(0, 10);
        const today = new Date().toLocaleDateString("en-CA", { timeZone: "America/New_York" });
        const dist = div.distributions.filter(x => x.factor);
        const paid=new Set(), ambiguous=new Set();
        for(const c of div.credited){
          if(c.amount<=0||!["DIV","DIVCGL","DIVCGS","DIVROC","DIVTXEX"].includes(c.type))continue;
          const matches=dist.filter(x=>c.symbol===x.symbol&&c.date>=x.exDate&&c.date<=plus(x.exDate,21));
          if(matches.length===1)paid.add(matches[0]);
          else for(const x of matches)ambiguous.add(x);
        }
        const miss=dist.filter(x=>!paid.has(x)), pending=miss.filter(x=>plus(x.exDate,21)>=today);
        const uncertain=miss.some(x=>ambiguous.has(x));
        const sum = arr => { const m = {}; arr.forEach(x => m[x.symbol] = (m[x.symbol] || 0) + 1); return Object.keys(m).map(s => s + " ×" + m[s]).join(", "); };
        if (miss.length && workerActive) PXD = priceOnly(miss, paperActiveParams().params.anchorKey);
        divLine = (uncertain?"Provisional comparison. Overlapping dividend dates prevent matching payments. ":"") + (pending.length ? 'Provisional comparison while dividends are pending. ' : '') + "Dividends since " + div.since + ": Alpaca credited " + (dist.length - miss.length) + " of " + dist.length + " distributions (" + money(div.credited.reduce((s, x) => s + (x.amount || 0), 0)) + ")" +
          (miss.length ? "; <b>unconfirmed</b>: " + sum(miss) + " — the simulated and buy-and-hold lines use price-only returns for those" + (pending.length ? ". Of these, " + sum(pending) + " went ex-dividend in the last 3 weeks and may still be paid." : ".") : "; lines use total return.");
      } else divLine = "Dividend verification unavailable. Comparisons suspended.";
      if (comparable && start && workerActive && idx[start] != null) {
        const head = [start+" through "+end+" · actual " + pct(lastA / eq[i0] - 1)];
        for (const [sym, label, color] of [["tqqq", "TQQQ buy & hold", "#94a3b8"], ["qqq", "QQQ buy & hold", "#64748b"]]) {
          const S = (PXD && PXD[sym + "_px"]) || D[sym], base = S[idx[start]];
          const ser = labels.map((x, k) => (k >= i0 && k<=final && idx[x] != null) ? eq[i0] * S[idx[x]] / base : null);
          datasets.push({ label, data: ser, borderColor: color, borderWidth: 1.2, pointRadius: 0, tension: 0, fill: false, spanGaps: true });
          const last = [...ser].reverse().find(v => v != null); if (last) head.push(label.split(" ")[0] + " " + pct(last / eq[i0] - 1));
        }
        lines.push(head.join(" &middot; "));
        const a = paperActiveParams(), sameDay = a.params.executeTiming === "sameClose";
        // Use the first eligible session's closing equity as a common baseline.
        // Daily history cannot attribute gains inside the activation session.
        const activation=workerActiveSince?Date.parse(workerActiveSince):NaN;
        const activationDay=Number.isFinite(activation)?new Date(activation).toLocaleDateString("en-CA",{timeZone:"America/New_York"}):null;
        const activationTime=Number.isFinite(activation)?new Date(activation).toLocaleTimeString("en-GB",{timeZone:"America/New_York"}):"";
        const eligible=x=>{
          const i=idx[x], prev=D.dates[i-1];
          if(!activationDay||!prev||x<activationDay)return false;
          if(a.params.rebalance==="weekly"&&E.dow(x)>=E.dow(prev))return false;
          if(a.params.rebalance==="monthly"&&x.slice(0,7)===prev.slice(0,7))return false;
          if(x>activationDay)return true;
          if(!sameDay)return activation<=Date.parse(x+"T13:00:00Z");
          const close=d.history.calendar?.find(day=>day.date===x)?.close;
          if(!close)return false;
          const mins=t=>Number(t.slice(0,2))*60+Number(t.slice(3,5))+Number(t.slice(6,8)||0)/60;
          return mins(activationTime)<=mins(close)-20;
        };
        const j0=labels.findIndex((x,k)=>k>=i0&&k<=final&&eq[k]>0&&eligible(x));
        const sStart=labels[j0];
        if(j0>=0&&sStart<end) {
          const simP = { ...a.params, startDate: sStart, endDate: end, initialCapital: eq[j0], accountType: "taxAdvantaged", tradingCostBps: 0, closeFill: "exact" };   // a few weeks: one simulated fill path would be noise
          const bt = E.runBacktest(PXD ? { ...D, ...PXD } : D, simP);
          if (PXD && !bt.error) {   // what the dividends would have been worth over the same window
            const tr = E.runBacktest(D, simP);
            if (!tr.error) divLine += " Over the simulated window they'd have added " + pct(tr.equity[tr.equity.length - 1] / bt.equity[bt.equity.length - 1] - 1) + " with a real brokerage.";
          }
          if (!bt.error) {
            const byDate = {}; bt.dates.forEach((x, k) => byDate[x] = bt.equity[k]);
            const sim = labels.map(x => byDate[x] != null ? byDate[x] : null);
            datasets.splice(1, 0, { label: "Simulated "+(sameDay?"(close approximation) ":"")+a.name, data: sim, borderColor: "#6366f1", borderDash: [5, 4], borderWidth: 1.6, pointRadius: 0, tension: 0, fill: false, spanGaps: true });
            const lastS = sim[final];
            if (lastS) lines.push(sStart + " through "+end+" (" + a.name + " · closing baseline): actual " + pct(lastA / eq[j0] - 1) + " vs simulated " + pct(lastS / eq[j0] - 1) +
              " (pretax, no costs, " + (sameDay ? "final close approximation" : "next-open fills"+(bt.anchorFallbackDays?", anchor close-to-close on "+bt.anchorFallbackDays+" sessions":"")) + ")" + ". Baseline-session returns excluded.");
          }
        }else lines.push("Strategy comparison awaits a verified activation and two eligible closing observations.");
      }
      if (divLine) lines.push(divLine);
      // Estimated taxes on the account's REAL fills (FIFO lots), at the active strategy's rates. The paper account
      // never pays them, so the after-tax line subtracts the tax owed on gains realized so far.
      if (workerActive && comparable && fills?.complete===true && Array.isArray(fills.fills) && fills.fills.length && i0 >= 0) {
        const tp = paperActiveParams().params;
        const credited = (div && Array.isArray(div.credited)) ? div.credited.map(x => ({ date: x.date, amount: x.amount })) : [];
        const tx = E.fifoTax(fills.fills, { stRate: tp.stRate, ltRate: tp.ltRate, incomeRate: tp.incomeRate, income: credited });
        const held=Object.fromEntries((d.positions||[]).map(p=>[p.symbol,p.qty]));
        const reconciled=[...new Set([...Object.keys(held),...Object.keys(tx.openLots)])]
          .every(k=>Math.abs((held[k]||0)-(tx.openLots[k]||0))<1e-6);
        if(tx.unmatched>0||!reconciled){
          lines.push("Tax estimate unavailable. Recorded fills do not reconcile with the account.");
        }else{
        let pi = 0;
        const owed = labels.map(x => { while (pi < tx.points.length && tx.points[pi].date <= x) pi++; return pi ? tx.points[pi - 1].cum : 0; });
        const at = eq.map((v, k) => (k >= i0 && v > 0) ? v - (owed[k]-owed[i0]) : null);
        datasets.splice(1, 0, { label: "Actual after-tax (estimated)", data: at, borderColor: "#dc2626", borderDash: [2, 3], borderWidth: 1.6, pointRadius: 0, tension: 0, fill: false, spanGaps: true });
        const yrs = Object.keys(tx.years).sort().map(y => { const r = tx.years[y]; return y + ": " + money(r.tax) + " (short-term gains " + money(r.st) + " @" + (tp.stRate != null ? tp.stRate : 35) + "%, long-term " + money(r.lt) + " @" + (tp.ltRate != null ? tp.ltRate : 15) + "%" + (r.income ? ", dividends " + money(r.income) : "") + ")"; }).join(" · ");
        const lastAT = at[final];
        lines.push("Estimated tax on actual trades (first-in first-out, realized gains): " + yrs + ". After-tax actual since " + start + ": " + pct(lastAT / eq[i0] - 1) + " vs " + pct(lastA / eq[i0] - 1) + " pretax" +
          (tx.carryForward.st < 0 || tx.carryForward.lt < 0 ? "; loss carried forward " + money(-(tx.carryForward.st + tx.carryForward.lt)) : "") +
          ". Wash sales, state tax and unrealized gains are not included" + (tx.unmatched > 1 ? "; " + money(tx.unmatched) + " of sales had no matching buy in the fill history" : "") + ".");
        }
      } else if(workerActive && (!comparable||fills?.complete!==true))lines.push("Tax estimate unavailable. Incomplete trade or dividend history.");
      const note = lines.join("<br>");
      if (paperChart) paperChart.destroy();
      paperChart = new Chart($("paperChart"), { type: "line", data: { labels, datasets },
        options: { responsive: true, maintainAspectRatio: false, animation: false, interaction: { mode: "index", intersect: false }, plugins: { legend: { display: datasets.length > 1, position: "bottom", labels: { boxWidth: 12, font: { size: 10 }, color: cssVar("--ink") } }, tooltip: { callbacks: { label: c => c.dataset.label + ": " + (c.parsed.y == null ? "" : money(c.parsed.y)) } } }, scales: { x: { ticks: { maxTicksLimit: 8, color: cssVar("--tick"), font: { size: 10 } }, grid: { display: false } }, y: { ticks: { callback: v => moneyShort(v), color: cssVar("--tick"), font: { size: 10 } }, grid: { color: cssVar("--grid") } } } } });
      if (note) host.insertAdjacentHTML("beforeend", "<div class='legend-note' style='margin-top:6px'>" + note + "</div>");
    }
  }
  function renderPaperPanel() {
    $("paperHost").innerHTML =
      "<div class='callout'><strong id='paperMarket'></strong><div id='paperNext'></div><div id='paperConfirmed'></div><div id='paperPending' role='status'></div></div>" +
      "<div class='ctl'><label>Worker URL</label><input id='paperUrl' placeholder='https://your-worker.workers.dev' style='width:230px'></div>" +
      "<div class='ctl'><label>Owner token for enrollment</label><input type='password' autocomplete='off' id='paperToken' placeholder='Only for first setup' style='width:230px'></div>" +
      "<div class='ctl'><label for='paperActiveSel'>Paper strategy</label><select id='paperActiveSel' style='width:230px'></select></div>" +
      "<div class='btn-row'><button class='btn' id='btnPaperConnect'>Save &amp; connect</button><button class='btn primary' id='btnPaperSave' disabled>Save active strategy</button></div><p class='hint'>Saving updates scheduled trading, even when the market is closed. Manual rebalancing requests immediate paper orders.</p><div id='paperBlock' class='legend-note'></div><div class='btn-row'><button class='btn' id='btnPaperExec' disabled>Rebalance now using prior close</button><button class='btn' id='btnPaperHistory'>Trade history</button><button class='btn ghost' id='btnPaperDry'>Preview scheduled trade (dry run)</button><button class='btn ghost' id='btnPaperNotify'>Send test notification</button></div>" +
      "<div class='nl-status' id='paperStatus'></div><div id='paperResult'></div><div id='paperHistory'></div><div id='paperAccount' style='margin-top:10px'></div><div id='recoveryTracker' role='status' aria-live='polite' style='margin:10px 0'></div><div id='paperRuns' style='margin-top:10px'></div>";
    $("paperUrl").value = paperCfg.url || ""; $("paperToken").value = paperCfg.token || "";
    const pas = $("paperActiveSel");
    if (pas) { renderPaperActiveSel(); pas.onchange = () => { paperCfg.activeId = pas.value; savePaperCfg(); setPaperStatus("");renderPaperState();checkAlignment.preview(); }; }
    $("btnPaperSave").onclick=pushActiveStrategy;
    $("btnPaperConnect").onclick = () => { marketData=null;paperLog=null;workerActiveSince=null;publishedAlerts=null; lastHistory=null; revision=null; workerActive=null; snapshot=null; paperCfg.url = $("paperUrl").value.trim(); paperCfg.token = $("paperToken").value.trim(); savePaperCfg(); renderPaperActiveSel();refreshMarket();checkAlignment().then(()=>paperConnect()); backup?.retry(); };
    $("btnPaperExec").onclick = paperExecute;
    window.setInterval(()=>{if(!document.hidden)refreshMarket();},60000);
    window.setInterval(()=>{if(!document.hidden)renderPaperState();},10000);
    document.addEventListener("visibilitychange",()=>{if(!document.hidden)refreshMarket();});
    $("btnPaperHistory").onclick = paperHistory;
    $("btnPaperDry").onclick = paperDryRun;
    refreshDelivery = StrategyBackup.notifications(paperFetch, () => !!ownerSession());
  }
  // Scheduled rebalancing runs in the Worker (Cloudflare cron, weekdays before the open). Show its log.
  const RUN_LABEL = { "traded": "Traded", "skipped-band": "No trade (within band)", "skipped-cadence": "No trade (not a rebalance day)",
    "error": "ERROR", "dry-run": "Preview", "not-a-trading-day": "Market closed today", "already-ran": "Already ran today",
    "outside-window": "Waiting for the near-close window", "same-day-strategy": "Same-day strategy (trades near the close)", "not-same-day-strategy": "Not a same-day strategy" };
  const activeTiming = () => (workerActive && workerActive.params && workerActive.params.executeTiming === "sameClose")
    ? "same-day strategy: trades ~15 min before the close (fill subject to broker confirmation)"
    : "weekdays before the open (signal from the prior close, fills at the open)";
  const fmtTargets = t => (t || []).map(x => x.symbol + " " + Math.round(x.weight * 100) + "%").join(", ");
  function renderRecovery(job) {
    const host=$("recoveryTracker");
    if(!host)return;
    host.replaceChildren();
    const line=(tag,text)=>{
      const el=document.createElement(tag); el.textContent=text; host.append(el);
    };
    if(!job){line("div","Automatic recovery · No tracked rebalance yet");return;}
    const labels={"pending-sales":"Waiting for sales","pending-buys":"Waiting for purchases",confirming:"Verifying broker response",review:"Manual review required",filled:"Rebalance verified",planned:"Preparing orders"};
    line("strong",(labels[job.status]||job.status)+" · "+job.strategy+" · "+job.session);
    for(const item of job.results){
      line("div",item.side.toUpperCase()+" "+item.symbol+" · "+item.status.replaceAll("_"," ")+(item.filled?" · "+item.filled+" shares filled":""));
    }
    if(job.error)line("div",job.error);
    line("div","Last check "+new Date(job.updated).toLocaleString()+(job.monitoring&&!job.active?" · Monitoring accepted orders only. New submissions frozen.":job.active?" · Automatic recovery on existing Worker ticks (every 5 min from 13:00 to 20:55 UTC on weekdays)":""));
  }
  window.setInterval(()=>{
    if(!document.hidden&&paperCfg.url&&(paperCfg.token||ownerSession()))paperRuns();
  },60000);
  async function paperRuns(initial=false) {
    const host = $("paperRuns"); if (!host) return;
    try {
      const log=await paperFetch("/runs");
      paperLog=Array.isArray(log.runs)?log.runs:null;renderPaperState();
      renderRecovery(log.recovery);
      const job=log.recovery;
      const signature=JSON.stringify(job?[job.session,job.status,job.results.map(a=>[a.orderId,a.status,a.filled])]:[]);
      if(recoverySignature!==signature){
        if(!job||(initial&&recoverySignature===null&&!job.active)||await paperConnect(true))recoverySignature=signature;
      }
      const runs = (log.runs || []).slice(0, 8);
      if (!runs.length) { host.innerHTML = "<div class='legend-note'>Automated rebalancing (Cloudflare scheduler): no runs logged yet. Active strategy timing: " + activeTiming() + ".</div>"; return; }
      const rows = runs.map(r => "<tr><td style='text-align:left'>" + r.session + "</td><td style='text-align:left;font-weight:600;color:" + (r.status === "error" ? "var(--red)" : r.status === "traded" ? "var(--green)" : "var(--muted)") + "'>" + (RUN_LABEL[r.status] || r.status) + "</td><td style='text-align:left'>" + (r.strategy || "") + "</td><td style='text-align:left'>" + fmtTargets(r.targets) + "</td><td style='text-align:left'>" +
        (r.error ? "<span style='color:var(--red)'>" + r.error + "</span>" : (r.results && r.results.length ? r.results.map(x => x.symbol + " " + (x.side || x.action || "") + (x.notional ? " " + money(x.notional) : "") + (" ("+(x.status || (x.ok?"submitted":"failed"))+")")).join("; ") : (r.drift != null ? "drift " + (Math.round(r.drift * 1000) / 10) + "%" : ""))) + "</td></tr>").join("");
      host.innerHTML = "<div class='legend-note' style='margin-bottom:4px'><b>Automated runs</b> &mdash; Cloudflare scheduler; active strategy timing: " + activeTiming() + ".</div>" +
        "<div class='scroll-x'><table class='cmp'><thead><tr><th style='text-align:left'>Session</th><th style='text-align:left'>Outcome</th><th style='text-align:left'>Strategy</th><th style='text-align:left'>Target</th><th style='text-align:left'>Orders / detail</th></tr></thead><tbody>" + rows + "</tbody></table></div>";
    } catch (e) { $("recoveryTracker").textContent="Recovery status unavailable"; host.innerHTML = "<div class='legend-note'>Automation log unavailable (" + e.message + "). Deploy the updated Worker (<code>npx wrangler deploy</code>) to enable the Cloudflare scheduler.</div>"; }
  }
  async function paperDryRun() {
    setPaperStatus("Asking the Worker what the scheduler would do right now&hellip;");
    try {
      const r = await paperFetch("/run-now", { method: "POST", body: JSON.stringify({ dry: true }) });
      if (r.status === "error") { setPaperStatus("Preview failed: " + r.error, true); return; }
      if (r.status === "not-a-trading-day") { setPaperStatus("Market is closed today — the scheduler would do nothing.", false); return; }
      const orders = (r.plan && r.plan.orders || []).map(o => o.symbol + " " + o.side + " " + money(o.notional)).concat((r.plan && r.plan.closes || []).map(s => s + " close"));
      const what = r.status === "skipped-cadence" ? "no trade (not a rebalance day for this strategy's cadence)"
        : (r.plan && r.plan.skipped) ? "no trade — within the " + Math.round((r.band || 0) * 100) + "% band (drift " + (Math.round((r.drift || 0) * 1000) / 10) + "%)"
        : (orders.length ? "would place: " + orders.join("; ") : "no orders needed");
      setPaperStatus("<b>Preview (" + (r.strategy || "active strategy") + ")</b> for " + r.session + " using the " + r.signalDate + " close (" + r.source + "), target " + fmtTargets(r.targets) + " &rarr; " + what + ". Nothing was submitted.", false);
    } catch (e) { setPaperStatus("Preview unavailable: " + e.message + " (deploy the updated Worker: npx wrangler deploy).", true); }
  }

  function renderPaperActiveSel() {
    const pas = $("paperActiveSel"); if (!pas) return;
    const w = workerActive ? `<option value="__worker">Worker's active: ${workerActive.name}</option>` : "";
    pas.innerHTML = w + cfgVerOptions();
    const id=paperCfg.activeId || (workerActive ? "__worker" : "__current");
    if(![...pas.options].some(o=>o.value===id)){
      const missing=new Option("Selection unavailable",id);
      missing.disabled=true; pas.add(missing);
    }
    pas.value=id;renderPaperState();
  }
  // On load: read the Worker's active strategy; open the dashboard on it (unless a "Default on open" was chosen
  // in this browser), then connect the paper panel so the actual-vs-simulated overlay is visible immediately.
  async function paperBootstrap(keepControls = false) {
    if (!paperCfg.url || (!paperCfg.token && !ownerSession())) return;
    refreshDelivery();
    refreshMarket();
    try {
      await paperFetch("/config");
      let dv = null; try { dv = localStorage.getItem("lrs_default_version"); } catch (e) {}
      if (workerActive && !dv && !keepControls && !ownerSession()) {
        params = { ...DEFAULTS, ...structuredClone(workerActive.params), endDate: D.dates[D.dates.length - 1] };
        prevAnchor = params.anchorKey; buildControls(); updateSummary(); run();
        setNL("Opened on your active paper strategy “" + workerActive.name + "” (from your Worker). Choose a “Default on open” to override.");
      }
    } catch (e) { /* Worker unreachable: keep the local view */ }
    paperConnect();
  }

  function init() {
    checkAlignment = StrategyBackup.monitor(
      async () => acceptConfig(await workerRequest("/config", { cache: "no-store", signal: AbortSignal.timeout(15000) })),
      () => !!(paperCfg.url && (paperCfg.token || ownerSession())), ()=>[discrepancy(),alertDifference()].filter(Boolean).join(' · ')
    );
    $("dataBadge").innerHTML = `${META.start} &rarr; ${META.end} &middot; ${META.n.toLocaleString()} days &middot; ${META.source}`;
    $("envNote").innerHTML = (window.cowork && window.cowork.askClaude) ? "AI plain-English editing: ON" : "AI editing off — using built-in parser";
    $("foot").innerHTML = `Anchors before their launch are calibrated proxies. Leveraged-ETF prices include fund expense ratios. Taxes are modeled (first-in first-out lots, yearly payment, no wash-sale rule) — an approximation, not tax advice. ADX = Average Directional Index (whipsaw); the ADX <i>anchor</i> is the Adams Diversified Equity Fund. Educational tool, not investment advice.`;
    restore(); let _theme = false; try { _theme = localStorage.getItem("lrs_theme") === "dark"; } catch (e) {} applyTheme(_theme); buildControls(); updateSummary(); renderAlerts(); loadPaperCfg(); renderPaperPanel();
    $("themeToggle").onclick = () => applyTheme(!document.body.classList.contains("dark"));
    comparisonControls();
    $("btnRun").onclick = run;
    document.addEventListener("input",ev=>{
      if(ev.target.matches("input[type=number][id^=c_],[data-lk]")&&(!lastRun||settingsProblem(readParams())))run();
    });
    $("btnSave").onclick = saveVersion;
    $("btnUpdate").onclick = updateVersion;
    if (editingVersionId && versions.find(v => v.id === editingVersionId)) { $("btnUpdate").style.display = ""; $("btnUpdate").textContent = "Update version"; }
    $("btnReset").onclick = () => { params = structuredClone(DEFAULTS); prevAnchor = params.anchorKey; editingVersionId = null; $("btnUpdate").style.display = "none"; buildControls(); updateSummary(); persist(); run(); };
    $("btnNl").onclick = applyNL;
    $("nlInput").addEventListener("keydown", e => { if (e.key === "Enter") applyNL(); });
    $("btnExportCfg").onclick = exportConfig;
    $("btnExportVers").onclick = exportVersions;
    $("btnImportVers").onclick = () => $("importVersFile").click();
    $("importVersFile").addEventListener("change", importFile);
    $("btnExportMd").onclick = exportMarkdown;
    $("btnPdf").onclick = savePDF;
    $("throughLatest").onchange=run;
    $("logScale").addEventListener("change", () => renderChart(currentChartType));
    document.querySelectorAll("#chartTabs .tab").forEach(t => t.onclick = () => renderChart(t.dataset.chart));
    run();
    ShadowTracker.mount();
    backup = StrategyBackup.start({
      read: () => versions,
      connected: () => !!(paperCfg.url && (paperCfg.token || ownerSession())),
      send: body => paperFetch("/strategy-backup", { method: "POST", body, redirect: "error", signal: AbortSignal.timeout(20000) }),
      replace: list => {
        versions = list;
        editingVersionId = null;
        $("btnUpdate").style.display = "none";
        compare.ver = {};
        persist(); run(); refreshAlignment();
      }
    }, freshBrowser);
    ownerPanel = StrategyBackup.ownerPanel({
      ready: backup.ready,
      token: () => $("paperToken").value.trim(),
      read: () => ({
        params: checkedSettings(), theme: document.body.classList.contains("dark") ? "dark" : "light",
        auto: $("backupAuto").checked, compare, alerts: alertSel(), editing: editingVersionId || null,
        active: paperCfg.activeId || null, defaultVersion: localStorage.getItem("lrs_default_version"),
        throughLatest: $("throughLatest").checked, logScale: $("logScale").checked, chart: currentChartType
      }),
      apply(value) {
        params = { ...DEFAULTS, ...value.params }; prevAnchor = params.anchorKey;
        compare = value.compare;
        editingVersionId = versions.some(v => v.id === value.editing) ? value.editing : null;
        $("btnUpdate").style.display = editingVersionId ? "" : "none";
        $("btnUpdate").textContent = "Update version";
        if (value.defaultVersion) localStorage.setItem("lrs_default_version", value.defaultVersion);
        else localStorage.removeItem("lrs_default_version");
        $("cfgVerSel").value = value.defaultVersion || "__current";
        saveAlertSel(value.alerts);
        paperCfg.activeId = value.active;
        currentChartType = value.chart;
        $("throughLatest").checked=!!value.throughLatest;
        $("logScale").checked = value.logScale;
        backup.setEnabled(value.auto);
        applyTheme(value.theme === "dark");
        buildControls(); updateSummary(); persist(); run();
      },
      connect() {
        paperCfg = {url:StrategyBackup.worker, activeId:paperCfg.activeId, token:""};
        savePaperCfg();
        $("paperUrl").value = paperCfg.url;
        $("paperToken").value = "";
        paperBootstrap(true);
        backup.retry();
      }
    });
    if (!ownerPanel?.session()) paperBootstrap();
  }
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", init); else init();
})();
