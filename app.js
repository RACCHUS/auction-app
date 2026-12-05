/* Auction checklist: walk a property, mark the work, add notes and photos, see the highest bid change.
   Everything you enter stays on this phone (localStorage for answers, IndexedDB for photos).
   data.json comes from the workspace and updates whenever the phone has signal. */
(function () {
  "use strict";
  const $app = document.getElementById("app");
  const KEY = "fa.state.v1", DATA_KEY = "fa.data.v1";
  const YEAR = new Date().getFullYear();
  let data = null, state = load(), view = { screen: "home", id: null, tab: "check", open: {} }, note = "";
  const urls = {};

  // ---------- storage ----------
  function load() {
    try { return Object.assign({ props: {}, own: [], settings: {} }, JSON.parse(localStorage.getItem(KEY)) || {}); }
    catch (e) { return { props: {}, own: [], settings: {} }; }
  }
  function save() { localStorage.setItem(KEY, JSON.stringify(state)); }
  let dbp = null;
  function db() {
    dbp = dbp || new Promise((ok, bad) => {
      const r = indexedDB.open("fa-photos", 1);
      r.onupgradeneeded = () => r.result.createObjectStore("photos", { keyPath: "id" }).createIndex("prop", "prop");
      r.onsuccess = () => ok(r.result); r.onerror = () => bad(r.error);
    });
    return dbp;
  }
  async function tx(mode, fn) {
    const d = await db();
    return new Promise((ok, bad) => {
      const t = d.transaction("photos", mode), store = t.objectStore("photos");
      const res = fn(store);
      t.oncomplete = () => ok(res && res.result !== undefined ? res.result : res); t.onerror = () => bad(t.error);
    });
  }
  const photosFor = id => tx("readonly", s => s.index("prop").getAll(id));
  const putPhoto = rec => tx("readwrite", s => s.put(rec));
  const dropPhoto = id => tx("readwrite", s => s.delete(id));
  let photoCache = {};
  async function refreshPhotos(id) { photoCache[id] = (await photosFor(id)).sort((a, b) => a.time - b.time); render(); }
  function url(rec) { return urls[rec.id] || (urls[rec.id] = URL.createObjectURL(rec.blob)); }

  async function shrink(file) {
    try {
      const bmp = await createImageBitmap(file);
      const s = Math.min(1, 1600 / Math.max(bmp.width, bmp.height));
      const c = document.createElement("canvas");
      c.width = Math.round(bmp.width * s); c.height = Math.round(bmp.height * s);
      c.getContext("2d").drawImage(bmp, 0, 0, c.width, c.height);
      return await new Promise(ok => c.toBlob(b => ok(b || file), "image/jpeg", 0.82));
    } catch (e) { return file; }
  }

  // ---------- data ----------
  async function getData() {
    try { data = JSON.parse(localStorage.getItem(DATA_KEY)); } catch (e) { data = null; }
    if (data) render();
    await update(false);
  }
  async function update(loud) {
    try {
      const r = await fetch("data.json?t=" + Date.now(), { cache: "no-store" });
      if (!r.ok) throw new Error(r.status);
      const fresh = await r.json();
      const changed = !data || fresh.version !== data.version;
      data = fresh; localStorage.setItem(DATA_KEY, JSON.stringify(fresh));
      note = changed ? `Updated: data from ${fresh.version}` : (loud ? "Already up to date" : "");
    } catch (e) {
      note = data ? (loud ? "No signal: using the data saved on this phone" : "") : "No data yet. Open the app once with signal.";
    }
    render();
  }

  // ---------- figures ----------
  const money = v => v === null || v === undefined || isNaN(v) ? "-" : (v < 0 ? "-$" : "$") + Math.round(Math.abs(v)).toLocaleString("en-US");
  const esc = s => String(s === null || s === undefined ? "" : s).replace(/[&<>"]/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
  const all = () => (data ? data.properties : []).concat(state.own);
  const find = id => all().find(p => p.id === id);
  function ps(id) {
    return state.props[id] || (state.props[id] = { facts: {}, value: null, marks: {}, notes: { before: "", after: "" }, result: {}, monthly: null, liens: null, roof_type: null });
  }
  const settings = () => Object.assign({}, data.settings, state.settings);
  const facts = p => Object.assign({}, p.facts, ps(p.id).facts);
  const marks = p => Object.assign({}, p.marks || {}, ps(p.id).marks);
  function guesses(p) {
    const mine = ps(p.id).facts, moved = ["year_built", "roof_year"].some(k => k in mine && mine[k] !== p.facts[k]);
    return p.guesses && !moved ? p.guesses : Calc.guesses(data, facts(p), YEAR);
  }
  function calcSettings(p) {
    const s = ps(p.id);
    return Object.assign(settings(), { liens: s.liens !== null && s.liens !== undefined ? s.liens : (p.liens || 0) }, s.roof_type ? { roof_type: s.roof_type } : {},
      typeof p.premium_pct === "number" ? { premium_pct: p.premium_pct } : {});  // a house sold elsewhere (Hubzu) carries its own premium
  }
  const worth = p => { const s = ps(p.id); return s.value !== null && s.value !== undefined ? s.value : (p.value && p.value.value) || null; };
  const monthly = p => { const s = ps(p.id); return s.monthly !== null && s.monthly !== undefined ? s.monthly : (p.monthly || settings().insurance_monthly); };
  function figures(p) {
    const st = calcSettings(p), f = facts(p), work = Calc.lines(data, st, f, marks(p), guesses(p), ps(p.id).extras), w = worth(p), m = monthly(p);
    const at = (profit, cost, value, keep) => value ? Calc.bid(st, value, cost, m, profit, keep) : null;
    const low = p.value && p.value.low && worth(p) === (p.value && p.value.value) ? p.value.low : null;
    return { st, f, work, w, m, low, at, bid: at(st.profit_pct, work.typical, w), worst: at(st.profit_pct, work.high, w),
             soft: low ? at(st.profit_pct, work.typical, low) : null };
  }

  // ---------- screens ----------
  function render() {
    if (!data) { $app.innerHTML = `<header><div class="row"><h1>Auction checklist</h1></div></header><main><div class="card">${esc(note || "Loading...")}</div></main>`; return; }
    const p = view.id && find(view.id);
    if (view.screen === "prop" && p) return renderProp(p);
    if (view.screen === "add") return renderAdd();
    if (view.screen === "settings") return renderSettings();
    renderHome();
  }

  // Copy an address to paste into maps, the county sites or a message. Falls back to a hidden text box where the clipboard API is missing.
  async function copyText(btn) {
    const text = btn.dataset.text;
    try { await navigator.clipboard.writeText(text); }
    catch (err) {
      const box = document.createElement("textarea"); box.value = text; box.setAttribute("readonly", ""); box.style.position = "fixed"; box.style.opacity = "0";
      document.body.appendChild(box); box.select(); box.setSelectionRange(0, text.length); document.execCommand("copy"); box.remove();
    }
    const was = btn.textContent; btn.textContent = "Copied"; btn.classList.add("done");
    setTimeout(() => { btn.textContent = was; btn.classList.remove("done"); }, 1500);
  }

  function renderHome() {
    const st = settings();
    const cards = all().map(p => {
      const g = figures(p), checked = Object.keys(marks(p)).filter(k => BIG.includes(k) || k in QUICK).length;
      return `<div class="card list">${p.when ? `<div class="when">${esc(p.when)}</div>` : ""}<div class="addr"><b>${esc(p.address)}</b>${`<button class="copy" data-act="copy" data-text="${esc(p.copy || p.address)}">Copy address</button>`}</div><a href="#" data-act="open" data-id="${esc(p.id)}">
        <div style="display:flex;justify-content:flex-end;gap:8px"><span class="chip ${p.source === "full" ? "t-brand" : "t-unset"}">${p.source === "full" ? "Full analysis" : "Quick estimate"}</span></div>
        <div class="three" style="margin-top:8px"><div><small class="muted">Bid at ${st.profit_pct}%</small><br><b>${money(g.bid)}</b></div>
        <div><small class="muted">Repairs</small><br><b>${money(g.work.typical)}</b></div><div><small class="muted">Fixed up</small><br><b>${money(g.w)}</b></div></div>
        <div class="muted" style="margin-top:6px">${checked} of ${BIG.length + Object.keys(QUICK).length} checked${ps(p.id).result.outcome ? " · result recorded" : ""}</div></a></div>`;
    }).join("");
    $app.innerHTML = `<header><div class="row"><h1>Auction checklist</h1><button data-act="settings">Settings</button></div></header>
      <main>${note ? `<div class="card warn">${esc(note)}</div>` : ""}
      ${data.auction ? `<h2>${esc(data.auction)}</h2>` : ""}${cards}
      <button class="btn wide" data-act="add">+ Add a house</button>
      <p class="muted" style="margin-top:16px">Data from ${esc(data.version)}. It updates by itself when you have signal.
      <a href="#" data-act="update">Check now</a></p></main>`;
  }

  function bidbar(p, g) {
    const st = g.st;
    return `<div class="bidbar"><div class="big"><small>Highest bid at ${st.profit_pct}%</small><b>${money(g.bid)}</b>
      <small>${st.premium_pct ? `you pay ${money(g.bid * (1 + st.premium_pct / 100))} with ${st.premium_pct}%` : ""}</small></div>
      <div><small>Repairs</small><b>${money(g.work.typical)}</b><small>high ${money(g.work.high)}</small></div>
      <div><small>Fixed up</small><b>${money(g.w)}</b><small>${p.source === "full" && ps(p.id).value === null ? "full analysis" : "yours"}</small></div></div>`;
  }

  function renderProp(p) {
    const g = figures(p), tabs = [["check", "Checklist"], ["numbers", "Numbers"], ["before", "Before"], ["after", "After"], ["photos", "Photos"], ["share", "Share"]];
    if (!photoCache[p.id]) { photoCache[p.id] = []; refreshPhotos(p.id); }
    const body = { check: tabCheck, numbers: tabNumbers, before: tabBefore, after: tabAfter, photos: tabPhotos, share: tabShare }[view.tab](p, g);
    $app.innerHTML = `<header><div class="row"><button data-act="home">‹ Back</button><h1>${esc(p.address.split(",")[0])}</h1></div>${bidbar(p, g)}</header>
      <main><div class="addr top-addr">${p.when ? `<span class="when">${esc(p.when)}</span>` : ""}<b>${esc(p.address)}</b>${`<button class="copy" data-act="copy" data-text="${esc(p.copy || p.address)}">Copy address</button>`}</div><div class="tabs">${tabs.map(([k, n]) => `<button class="${view.tab === k ? "on" : ""}" data-act="tab" data-tab="${k}">${n}</button>`).join("")}</div>${body}</main>`;
  }

  /* One color for each status, used everywhere: gray not checked, green fine, amber a repair, red a major job,
     purple a guess, blue your own price. */
  const MAJOR_AT = 5000;  // red from here up: the work that moves a bid most
  const costTone = cost => cost >= MAJOR_AT ? "replace" : "repair";
  function status(p, g, key) {
    const m = marks(p)[key] || {}, line = g.work.lines.find(l => l.key === key);
    const miss = g.work.missing.find(x => x.startsWith(data.items[key].label + ":"));
    if (line && line.yours) return { tone: "yours", text: (line.how === "your price" ? levelName(key, line.level || line.state) + ": yours " : "Your cost ") + money(line.typical) };
    if (line && line.guess) return { tone: "guess", text: `Guess: ${levelName(key, line.level || line.state)} ${money(line.typical)}` };
    if (line) return { tone: costTone(line.typical), text: `${levelName(key, line.level || line.state)} ${money(line.typical)}` };
    if (miss) return { tone: "repair", text: "Needs a number" };
    if (m.state === "fine" || m.level === "none") return { tone: "fine", text: "Fine" };
    return { tone: "unset", text: "Not checked" };
  }
  function chip(p, g, key) { const s = status(p, g, key); return `<span class="chip t-${s.tone}">${esc(s.text)}</span>`; }
  const LEGEND = `<div class="legend">${[["unset", "Not checked"], ["fine", "Fine"], ["repair", "Repair"], ["replace", "Major"], ["guess", "Guess"], ["yours", "Your price"]]
    .map(([t, n]) => `<span class="chip t-${t}">${n}</span>`).join("")}</div>`;
  const SHORT = { electrical: { repairs: "Small repairs", circuit: "New circuit", panel: "One panel", panels: "Both panels", rewire: "Rewire + panels", none: "Fine" },
                  plumbing: { repairs: "Small repairs", partial: "Part of the house", repipe: "Repipe", none: "Fine" } };
  function levelName(key, level) {
    if (level === "convert") return "Window units to central";
    if (SHORT[key] && SHORT[key][level]) return SHORT[key][level];
    const n = (data.items[key].names || {})[level];
    return n ? n.split(":")[0] : level;
  }

  // Checked first: the work that can move the cost by thousands, biggest first.
  const BIG = ["roof", "structure", "electrical", "plumbing", "ac", "kitchen", "bathrooms", "floors", "exterior", "windows", "pests"];
  // Quick checks: fine unless you switch on a problem, which adds the usual job.
  const QUICK = { water_heater: "replace", paint: "replace", walls: "repair", cleanout: "replace", appliances: "replace", insulation: "replace", site: "replace" };
  // Small things: added under Other with your own price, from a suggestion or typed.
  const MINOR = ["trim", "dumpster"];

  function counted(p, g, key) { return g.work.lines.some(l => l.key === key); }

  function card(p, g, key, top) {
    const it = data.items[key];
    return `<div class="card item t-${status(p, g, key).tone}"><div class="top"><span class="name" data-act="toggle" data-key="${key}">${esc(it.label)}</span>${top}
      <span class="muted" data-act="toggle" data-key="${key}">${(photoCache[p.id] || []).filter(r => r.item === key).length ? "📷" : ""} ${view.open[key] ? "▲" : "▼"}</span></div>
      ${view.open[key] ? `<div class="body">${itemBody(p, g, key, it)}</div>` : ""}</div>`;
  }

  function tabCheck(p, g) {
    const s = ps(p.id), shown = new Set([...BIG, ...Object.keys(QUICK)]);
    const done = keys => keys.filter(k => status(p, g, k).tone !== "unset" && status(p, g, k).tone !== "guess").length;
    const head = (n, title, keys) => `<h2 class="sec"><span class="num">${n}</span>${title}${keys ? `<span class="count">${done(keys)} of ${keys.length}</span>` : ""}</h2>`;
    const big = BIG.filter(k => data.items[k]), quick = Object.keys(QUICK).filter(k => data.items[k]);
    let html = LEGEND + head(1, "Big costs: check these first", big) + big.map(k => card(p, g, k, `<span data-act="toggle" data-key="${k}">${chip(p, g, k)}</span>`)).join("");
    html += head(2, "Quick checks: OK, or a problem", quick) + quick.map(k => {
      const st = status(p, g, k), line = g.work.lines.find(l => l.key === k), m = marks(p)[k] || {};
      const fine = m.state === "fine", problem = !!line && !line.guess;
      return card(p, g, k, `<div class="pair"><button class="${fine ? "on t-fine" : ""}" data-act="quick" data-key="${k}" data-val="fine">OK</button>
        <button class="${problem ? "on t-" + st.tone : line && line.guess ? "t-guess hint" : ""}" data-act="quick" data-key="${k}" data-val="problem">${line ? (line.guess ? "Guess " : "") + money(line.typical) : "Problem"}</button></div>`);
    }).join("");
    // Anything else already marked (from the workspace or before this layout) stays visible.
    const rest = Object.keys(marks(p)).filter(k => !shown.has(k) && data.items[k] && (counted(p, g, k) || g.work.missing.some(x => x.startsWith(data.items[k].label + ":"))));
    html += head(3, "Other: small things, with your price") + rest.map(k => card(p, g, k, `<span data-act="toggle" data-key="${k}">${chip(p, g, k)}</span>`)).join("");
    html += (s.extras || []).map((x, i) => `<div class="card item-extra t-yours"><div class="two"><input data-extra="name" data-i="${i}" value="${esc(x.name || "")}" placeholder="What it is">
        <input inputmode="decimal" type="number" min="0" data-extra="price" data-i="${i}" value="${x.price ?? ""}" placeholder="Price"></div>
        <div style="display:flex;gap:8px;margin-top:6px"><input data-extra="note" data-i="${i}" value="${esc(x.note || "")}" placeholder="Note"><button class="btn light" data-act="dropextra" data-i="${i}">✕</button></div></div>`).join("");
    const ideas = MINOR.filter(k => data.items[k]).map(k => {
      const r = Calc.estimate(data, g.st, g.f, k, "replace", null, null);
      return `<button class="btn light" data-act="addextra" data-name="${esc(data.items[k].label)}" data-price="${r && r.typical ? r.typical : ""}">+ ${esc(data.items[k].label)}${r && r.typical ? " ~" + money(r.typical) : ""}</button>`;
    }).join(" ");
    html += `<div class="choices"><button class="btn" data-act="addextra" data-name="" data-price="">+ Add an item</button></div><div class="muted">Suggestions: </div><div class="photos">${ideas}</div>`;
    return html + `<p class="muted">Purple is a guess from the year built and permits. It counts in the bid until you mark the item. Section counts leave out guesses and items not checked.</p>`;
  }

  function priceOf(p, g, key, level, m) {
    const mine = (m.prices || {})[level || "addons"];
    if (typeof mine === "number" && level) return "yours " + money(mine);
    let r;
    if (key === "electrical") r = Calc.electrical(data, g.st, g.f, level, m.circuits || 0, m.homes || null, m.labor);
    else if (key === "plumbing") r = Calc.plumbing(data, g.st, g.f, level, m.addons || [], m.homes || null, m.labor);
    else r = Calc.estimate(data, g.st, g.f, key, level, m.amount, m.labor);
    return r && r.typical !== null ? money(r.typical) : r ? "needs a number" : "your cost";
  }

  // Who usually does this job: ours when it is your usual work and you do your usual work, else hired.
  function usualLabor(g, key, level) { return Calc.usual(data, key, level === "convert" ? "replace" : level) && g.st.labor === "ours" ? "ours" : "paid"; }
  function hasMaterials(key, level) {
    if (level === "convert") level = "replace";
    const lv = (data.items[key].levels || {})[level];
    return !!(lv && lv.materials) && level !== "rewire";
  }

  function itemBody(p, g, key, it) {
    const m = marks(p)[key] || {}, gs = guesses(p)[key], line = g.work.lines.find(l => l.key === key);
    const tiered = key === "electrical" || key === "plumbing";
    const btn = (val, text, cls, on, sub) => `<button class="${cls} ${on ? "on" : ""}" data-act="mark" data-key="${key}" data-val="${val}">${text}${sub ? `<small>${sub}</small>` : ""}</button>`;
    let html = `<div class="muted" style="margin-bottom:8px">${esc(it.hint)}</div>`;
    let chosen = null;  // the job you picked, which opens its block
    if (tiered) {
      const level = m.level || (m.state === "fine" ? "none" : "");
      chosen = level && level !== "none" ? level : null;
      html += `<div class="choices">${btn("", "Not checked", gs && gs.level ? "guess" : "unset", !level, gs && gs.level ? "guess: " + levelName(key, gs.level) : "")}${btn("none", "Fine", "fine", level === "none")}` +
        Object.keys(it.levels).map(l => btn(l, levelName(key, l), level === l ? status(p, g, key).tone : "repair", level === l, priceOf(p, g, key, l, m))).join("") + `</div>`;
    } else {
      const state = m.state || "";
      chosen = state === "repair" || state === "replace" ? (line && line.level === "convert" ? "convert" : state) : null;
      if (key === "ac") html += `<label class="f">Cooling</label><div class="seg" style="margin-bottom:10px">${["central", "window"].map(c =>
        `<button class="${m.cooling === c ? "on" : ""}" data-act="cooling" data-key="ac" data-val="${c}">${c === "central" ? "Central air" : "Window units"}</button>`).join("")}</div>`;
      html += `<div class="choices">${btn("", "Not checked", gs && gs.level ? "guess" : "unset", !state, gs && gs.level ? "guess: " + levelName(key, gs.level) : "")}${btn("fine", "Fine", "fine", state === "fine")}` +
        ["repair", "replace"].filter(l => it.levels[l]).map(l => btn(l, l === "repair" ? "Repair" : "Replace", state === l ? status(p, g, key).tone : "repair", state === l, priceOf(p, g, key, l, m))).join("") + `</div>`;
    }
    if (gs && gs.why && line && line.guess) html += `<div class="why">Guess: ${esc(gs.why)}</div>`;

    if (chosen && !(typeof m.cost === "number")) {
      // One block for the job you picked: who does it and its price, together.
      const usual = usualLabor(g, key, chosen), labor = m.labor || usual, both = hasMaterials(key, chosen);
      const est = Calc.lines(data, g.st, g.f, Object.assign({}, marks(p), { [key]: Object.assign({}, m, { prices: {} }) }), guesses(p), []).lines.find(l => l.key === key);
      const mine = (m.prices || {})[chosen], typed = typeof mine === "number";
      html += `<div class="job t-${status(p, g, key).tone}"><div class="job-title">${esc(levelName(key, chosen === "convert" ? "convert" : chosen))}</div>`;
      html += both ? `<div class="seg">${[["ours", "Ours"], ["paid", "Hired"]].map(([v, t]) =>
          `<button class="${labor === v ? "on" : ""}" data-act="labor" data-key="${key}" data-val="${v}">${t}${v === usual ? " · usual" : ""}</button>`).join("")}</div>`
        : `<div class="muted">Hired: there is no materials-only price for this job</div>`;
      html += `<label class="f">Price</label><input class="price" inputmode="decimal" type="number" min="0" data-price="${esc(chosen)}" data-key="${key}" value="${typed ? mine : est ? est.typical : ""}">`;
      html += `<div class="muted" style="margin-top:4px">${typed ? `Your price. <a href="#" data-act="useestimate" data-key="${key}" data-val="${esc(chosen)}">Back to the estimate${est ? " " + money(est.typical) : ""}</a>`
        : est ? `Estimate, ${est.materials ? "materials only" : "hired"}: ${money(est.low)} to ${money(est.high)}. Type over it if you know the price.` : "Type your price."}</div>`;
      if (key === "roof" && chosen === "replace") { const rt = calcSettings(p).roof_type; html += `<label class="f">New roof</label><div class="seg">${["shingle", "metal"].map(c =>
        `<button class="${rt === c ? "on" : ""}" data-act="roof" data-val="${c}">${c === "shingle" ? "Shingles" : "Metal"}</button>`).join("")}</div>`; }
      if (!tiered) {
        const lv = it.levels[chosen === "convert" ? "replace" : chosen], per = lv && (labor === "ours" && lv.materials ? lv.materials.per : lv.per);
        if (per && per !== "job") html += `<label class="f">How many ${esc(data.per_names[per])} (blank: ${Calc.count(g.f, per) || "unknown"})</label>
          <input inputmode="decimal" type="number" min="0" data-mark="amount" data-key="${key}" value="${esc(m.amount || "")}">`;
      }
      if (key === "electrical") html += `<div class="two"><div><label class="f">Extra new circuits</label><input inputmode="numeric" type="number" min="0" data-mark="circuits" data-key="${key}" value="${esc(m.circuits || "")}"></div>
        <div><label class="f">Homes it covers (blank: ${g.f.units || 1})</label><input inputmode="numeric" type="number" min="1" data-mark="homes" data-key="${key}" value="${esc(m.homes || "")}"></div></div>`;
      if (key === "plumbing" && chosen === "repipe") html += `<label class="f">Homes it covers (blank: ${g.f.units || 1})</label><input inputmode="numeric" type="number" min="1" data-mark="homes" data-key="${key}" value="${esc(m.homes || "")}">`;
      html += `</div>`;
    } else if (typeof m.cost === "number" || key === "other") {
      html += `<label class="f">Your cost for the whole item</label><div class="two"><input inputmode="decimal" type="number" min="0" data-mark="cost" data-key="${key}" value="${m.cost ?? ""}">
        <button class="btn light" data-act="usecost" data-key="${key}">Use estimate</button></div>`;
    }
    if (key === "plumbing") html += `<label class="f">Also needs</label><div class="choices">` + Object.keys(it.addons).map(a =>
      `<button class="replace ${(m.addons || []).includes(a) ? "on" : ""}" data-act="addon" data-key="${key}" data-val="${a}">${esc(it.addon_names[a].split(",")[0])}<small>${priceOf(p, g, key, null, { addons: [a] })}</small></button>`).join("") + `</div>`;
    html += `<label class="f">Notes</label><textarea data-note="${key}">${esc(m.note || "")}</textarea>`;
    html += photoStrip(p, key);
    return html;
  }

  function photoStrip(p, key) {
    const list = (photoCache[p.id] || []).filter(r => (r.item || "") === key);
    return `<div class="photos">${list.map(r => `<img src="${url(r)}" data-act="view" data-photo="${r.id}">`).join("")}
      <label class="btn light photo-add">📷 Add photo<input type="file" accept="image/*" multiple data-photos="${key}"></label></div>`;
  }

  function tabNumbers(p, g) {
    const s = ps(p.id), st = g.st, full = p.source === "full" && p.value;
    const rows = [["Keep it: all in equals what it is worth", 0, true], ["Resell and break even", 0], ["10% profit", 10], ["15% profit", 15], ["20% profit", 20]];
    if (![0, 10, 15, 20].includes(Number(st.profit_pct))) rows.push([`${st.profit_pct}% profit (yours)`, Number(st.profit_pct)]);
    const like = all().filter(o => o.id !== p.id && worth(o) && facts(o).gla);
    const resized = p.facts.gla && g.f.gla && g.f.gla !== p.facts.gla && full;
    let html = `<div class="card"><label class="f">Fixed-up sale price</label><input inputmode="numeric" type="number" data-field="value" value="${s.value ?? ""}" placeholder="${p.value && p.value.value ? p.value.value : "type it"}">
      ${full ? `<div class="muted" style="margin-top:6px">Full analysis: ${money(p.value.value)}${p.value.low ? ` (${money(p.value.low)} to ${money(p.value.high)})` : ""}. ${esc(p.value.basis || "")}</div>` : ""}
      ${s.value !== null && full ? `<button class="btn light wide" data-act="resetvalue">Use the full analysis value</button>` : ""}
      ${resized ? `<button class="btn light wide" data-act="rescale">Rescale to ${g.f.gla} sq ft (rough, by price per sq ft)</button>` : ""}
      ${like.length ? `<label class="f">Or rough: price per sq ft of</label><select data-act-change="like"><option value="">choose a property</option>${like.map(o =>
        `<option value="${esc(o.id)}">${esc(o.address.split(",")[0])}: ${money(worth(o) / facts(o).gla)} a sq ft</option>`).join("")}</select>` : ""}</div>`;
    html += `<div class="card"><table><tr><th>Plan</th><th class="n">Highest bid</th><th class="n">Costs run high</th>${g.low ? `<th class="n">Worth ${money(g.low)}</th>` : ""}</tr>
      ${rows.map(([t, pr, keep]) => `<tr><td>${t}</td><td class="n"><b>${money(g.at(pr, g.work.typical, g.w, keep))}</b></td><td class="n">${money(g.at(pr, g.work.high, g.w, keep))}</td>
      ${g.low ? `<td class="n">${money(g.at(pr, g.work.typical, g.low, keep))}</td>` : ""}</tr>`).join("")}</table>
      <p class="muted">${st.premium_pct ? `Bids are before ${esc(p.house || "Sterling")}'s ${st.premium_pct}% premium, which is counted.` : "No buyer's premium."} Repairs include ${st.contingency_pct}% for surprises. Selling ${st.selling_pct}%, ${st.holding_months} months at ${money(g.m)} a month.</p></div>`;
    if (p.past_winners) html += `<div class="card"><b>Past Sterling winners</b> would have bid ${money(p.past_winners.bids[0])} to ${money(p.past_winners.bids[2])}, middle ${money(p.past_winners.bids[1])}.<div class="muted">${esc(p.past_winners.basis)}</div></div>`;
    html += `<div class="card"><b>The house</b><div class="three">${[["gla", "Sq ft"], ["beds", "Bedrooms"], ["baths", "Baths"], ["units", "Units"], ["year_built", "Year built"], ["roof_year", "Roof year"]].map(([k, t]) =>
      `<div><label class="f">${t}</label><input inputmode="decimal" type="number" data-fact="${k}" value="${g.f[k] ?? ""}"></div>`).join("")}</div>
      ${p.facts_source ? `<p class="muted">${esc(p.facts_source)}</p>` : ""}
      <div class="two"><div><label class="f">Holding cost a month</label><input inputmode="decimal" type="number" data-field="monthly" value="${s.monthly ?? ""}" placeholder="${Math.round(p.monthly || st.insurance_monthly)}"></div>
      <div><label class="f">Liens and back taxes</label><input inputmode="decimal" type="number" data-field="liens" value="${s.liens ?? ""}" placeholder="${p.liens || 0}"></div></div>
      ${p.liens_basis ? `<p class="muted">Back taxes and liens: ${esc(p.liens_basis)}</p>` : ""}
      <p class="muted">${esc(p.monthly_words || "Insurance only; property tax not counted. Type the full monthly cost if you know it.")}</p></div>`;
    html += `<div class="card"><b>Work in the bid</b><table>${g.work.lines.map(l => `<tr><td><span class="dot t-${l.yours ? "yours" : l.guess ? "guess" : costTone(l.typical)}"></span>${esc(l.label)}<div class="muted">${l.key === "extra" ? "your item" : esc(levelName(l.key, l.level || l.state))}${l.guess ? " (guess)" : ""}${l.yours ? "" : l.materials ? ", materials only" : ", hired"}</div></td><td class="n">${money(l.typical)}</td></tr>`).join("")}
      <tr><td><b>Total</b></td><td class="n"><b>${money(g.work.typical)}</b></td></tr></table>
      ${g.work.missing.length ? `<p class="muted">No cost yet: ${esc(g.work.missing.join("; "))}</p>` : ""}</div>`;
    if (p.source !== "full") html += `<button class="btn light wide" data-act="delete">Delete this house</button>`;
    return html;
  }

  function tabBefore(p) {
    const s = ps(p.id);
    return `${p.research && p.research.length ? `<div class="card"><b>From the research</b><ul class="notes">${p.research.map(r => /^[A-Z ]+[:(]/.test(r) ? `<li><b>${esc(r)}</b></li>` : `<li>${esc(r)}</li>`).join("")}</ul></div>` : ""}
      ${p.value && p.value.basis ? `<div class="card"><b>Fixed-up value</b><div class="muted">${esc(p.value.basis)}</div></div>` : ""}
      <div class="card"><label class="f">Your notes before the auction</label><textarea style="min-height:160px" data-pnote="before">${esc(s.notes.before)}</textarea></div>`;
  }

  function tabAfter(p) {
    const s = ps(p.id), r = s.result;
    const seg = (field, opts) => `<div class="seg">${opts.map(([v, t]) => `<button class="${r[field] === v ? "on" : ""}" data-act="result" data-field="${field}" data-val="${v}">${t}</button>`).join("")}</div>`;
    return `<div class="card"><label class="f">Result</label>${seg("outcome", [["sold", "Sold"], ["not_sold", "Not sold"], ["skipped", "Didn't bid"]])}
      <label class="f">Who won</label>${seg("winner", [["us", "We did"], ["other", "Someone else"]])}
      <div class="two"><div><label class="f">Winning bid (before the premium)</label><input inputmode="numeric" type="number" data-result="winning" value="${r.winning ?? ""}"></div>
      <div><label class="f">Opening bid</label><input inputmode="numeric" type="number" data-result="opening" value="${r.opening ?? ""}"></div></div>
      <label class="f">Bidders in the room</label><input inputmode="numeric" type="number" data-result="bidders" value="${r.bidders ?? ""}"></div>
      <div class="card"><label class="f">Your notes after</label><textarea style="min-height:160px" data-pnote="after">${esc(s.notes.after)}</textarea></div>`;
  }

  function tabPhotos(p) {
    const list = photoCache[p.id] || [];
    const groups = {};
    list.forEach(r => { (groups[r.item || ""] = groups[r.item || ""] || []).push(r); });
    return `<div class="card">Take photos now or later. Add them here unsorted and move each to an item when you have time, or add them inside an item.
      <div class="photos"><label class="btn photo-add">📷 Add photos<input type="file" accept="image/*" multiple data-photos=""></label></div></div>` +
      Object.entries(groups).map(([k, rs]) => `<div class="card"><b>${k ? esc(data.items[k] ? data.items[k].label : k) : "Not sorted yet"}</b>
        <div class="photos">${rs.map(r => `<img src="${url(r)}" data-act="view" data-photo="${r.id}">`).join("")}</div></div>`).join("");
  }

  function tabShare(p) {
    return `<div class="card">Send your checklist, notes and photos back to the computer. Share them to Claude, email or Drive.
      The workspace reads them as what you saw at the property.
      <button class="btn wide" data-act="share">Share notes and photos</button>
      <button class="btn light wide" data-act="sharetext">Share notes only (no photos)</button></div>
      <p class="muted">Photos from inside can show people's belongings or mail. They stay on this phone unless you share them.</p>`;
  }

  function renderAdd() {
    const like = all().filter(o => worth(o) && facts(o).gla);
    $app.innerHTML = `<header><div class="row"><button data-act="home">‹ Back</button><h1>Add a house</h1></div></header><main><div class="card">
      <label class="f">Address</label><input id="a-address" autocomplete="off">
      <div class="three">${[["gla", "Sq ft"], ["beds", "Bedrooms"], ["baths", "Baths"], ["units", "Units"], ["year_built", "Year built"], ["roof_year", "Roof year"]].map(([k, t]) =>
        `<div><label class="f">${t}</label><input inputmode="decimal" type="number" id="a-${k}" ${k === "units" ? 'value="1"' : ""}></div>`).join("")}</div>
      <label class="f">Fixed-up sale price, if you know it</label><input inputmode="numeric" type="number" id="a-value">
      ${like.length ? `<label class="f">Or rough: use the price per sq ft of</label><select id="a-like"><option value="">choose a property</option>${like.map(o =>
        `<option value="${esc(o.id)}">${esc(o.address.split(",")[0])}: ${money(worth(o) / facts(o).gla)} a sq ft</option>`).join("")}</select>` : ""}
      <button class="btn wide" data-act="create">Add it</button>
      <p class="muted">This is a quick estimate. Share it to Claude with signal for the full analysis; it arrives with the next update.</p></div></main>`;
  }

  function renderSettings() {
    const st = settings(), d = data.settings;
    const f = (k, t, unit) => `<div><label class="f">${t}</label><input inputmode="decimal" type="number" data-setting="${k}" value="${state.settings[k] ?? ""}" placeholder="${d[k]}${unit || ""}"></div>`;
    $app.innerHTML = `<header><div class="row"><button data-act="home">‹ Back</button><h1>Settings</h1></div></header><main><div class="card">
      <div class="two">${f("profit_pct", "Profit %")}${f("premium_pct", "Buyer's premium %")}${f("contingency_pct", "Extra for surprises %")}${f("selling_pct", "Selling costs %")}
      ${f("holding_months", "Months to resell")}${f("insurance_monthly", "Insurance a month $")}${f("closing_pct", "Your closing costs %")}</div>
      <label class="f">Who does the work, usually</label><div class="seg">${[["ours", "We do our usual work"], ["paid", "Hire all of it"]].map(([v, t]) =>
        `<button class="${st.labor === v ? "on" : ""}" data-act="setlabor" data-val="${v}">${t}</button>`).join("")}</div>
      <p class="muted">Usual work done yourselves: A/C, water heater, most plumbing, finish work, outside paint, small roof and electrical repairs.</p>
      <label class="f">New roofs priced as</label><div class="seg">${[["shingle", "Shingles"], ["metal", "Metal"]].map(([v, t]) =>
        `<button class="${st.roof_type === v ? "on" : ""}" data-act="setroof" data-val="${v}">${t}</button>`).join("")}</div>
      <button class="btn light wide" data-act="resetsettings">Back to the workspace's settings</button></div>
      <div class="card muted">Where the defaults come from: selling ${esc(d.sources.selling_pct)}. Months: ${esc(d.sources.holding_months)}. Insurance: ${esc(d.sources.insurance_monthly)}. Premium: ${esc(d.sources.premium_pct)}.</div></main>`;
  }

  // ---------- actions ----------
  function setMark(p, key, change) {
    const s = ps(p.id);
    s.marks[key] = Object.assign({}, marks(p)[key] || {}, change);
    Object.keys(s.marks[key]).forEach(k => { if (s.marks[key][k] === undefined || s.marks[key][k] === "") delete s.marks[key][k]; });
    save();
  }
  const num = v => v === "" || v === null || v === undefined || isNaN(Number(v)) ? undefined : Number(v);

  document.addEventListener("click", async e => {
    const t = e.target.closest("[data-act]");
    if (!t) return;
    const act = t.dataset.act, p = view.id && find(view.id), key = t.dataset.key;
    if (t.tagName === "A") e.preventDefault();
    if (act === "copy") return copyText(t);
    if (act === "open") { view = { screen: "prop", id: t.dataset.id, tab: "check", open: {} }; window.scrollTo(0, 0); }
    else if (act === "home") { view = { screen: "home" }; note = ""; }
    else if (act === "add") view = { screen: "add" };
    else if (act === "settings") view = { screen: "settings" };
    else if (act === "update") { note = "Checking..."; render(); return update(true); }
    else if (act === "tab") { view.tab = t.dataset.tab; window.scrollTo(0, 0); }
    else if (act === "toggle") view.open[key] = !view.open[key];
    else if (act === "mark") {
      const v = t.dataset.val;
      if (key === "electrical" || key === "plumbing") setMark(p, key, { level: v || undefined, state: v === "none" ? "fine" : undefined });
      else setMark(p, key, { state: v || undefined });
    }
    else if (act === "addon") { const m = marks(p)[key] || {}, a = new Set(m.addons || []); a.has(t.dataset.val) ? a.delete(t.dataset.val) : a.add(t.dataset.val); setMark(p, key, { addons: [...a] }); }
    else if (act === "cooling") setMark(p, "ac", { cooling: (marks(p).ac || {}).cooling === t.dataset.val ? undefined : t.dataset.val });
    else if (act === "quick") {
      const m = marks(p)[key] || {}, want = t.dataset.val === "fine" ? "fine" : QUICK[key];
      const problem = !!figures(p).work.lines.find(l => l.key === key && !l.guess);
      const already = want === "fine" ? m.state === "fine" : problem;
      setMark(p, key, { state: already ? undefined : want });  // tapping the chosen one again clears it
    }
    else if (act === "addextra") { const s = ps(p.id); (s.extras = s.extras || []).push({ name: t.dataset.name, price: num(t.dataset.price) }); save(); }
    else if (act === "dropextra") { ps(p.id).extras.splice(Number(t.dataset.i), 1); save(); }
    else if (act === "useestimate") { const m = marks(p)[key] || {}, pr = Object.assign({}, m.prices); delete pr[t.dataset.val]; setMark(p, key, { prices: pr }); }
    else if (act === "usecost") setMark(p, key, { cost: undefined });
    else if (act === "labor") {
      const m = marks(p)[key] || {}, g = figures(p), chosen = m.level || (m.cooling === "window" && m.state === "replace" ? "convert" : m.state);
      setMark(p, key, { labor: t.dataset.val === usualLabor(g, key, chosen) ? undefined : t.dataset.val });
    }
    else if (act === "roof") { ps(p.id).roof_type = t.dataset.val; save(); }
    else if (act === "resetvalue") { ps(p.id).value = null; save(); }
    else if (act === "rescale") { const f = facts(p); ps(p.id).value = Math.round(p.value.value / p.facts.gla * f.gla / 1000) * 1000; save(); }
    else if (act === "result") { const r = ps(p.id).result, f = t.dataset.field; r[f] = r[f] === t.dataset.val ? undefined : t.dataset.val; save(); }
    else if (act === "delete") { if (confirm("Delete this house and its notes from this phone?")) { state.own = state.own.filter(o => o.id !== p.id); delete state.props[p.id]; save(); view = { screen: "home" }; } }
    else if (act === "setlabor") { state.settings.labor = t.dataset.val; save(); }
    else if (act === "setroof") { state.settings.roof_type = t.dataset.val; save(); }
    else if (act === "resetsettings") { state.settings = {}; save(); }
    else if (act === "create") return create();
    else if (act === "view") return viewer(p, t.dataset.photo);
    else if (act === "share") return share(p, true);
    else if (act === "sharetext") return share(p, false);
    render();
  });

  document.addEventListener("change", async e => {
    const t = e.target, p = view.id && find(view.id);
    if (t.dataset.photos !== undefined && t.files && t.files.length) {
      const files = [...t.files];
      note = `Saving ${files.length} photo${files.length > 1 ? "s" : ""}...`;
      for (const f of files) await putPhoto({ id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`, prop: p.id, item: t.dataset.photos, time: Date.now(), blob: await shrink(f) });
      note = ""; return refreshPhotos(p.id);
    }
    if (t.dataset.extra) {
      const x = ps(p.id).extras[Number(t.dataset.i)];
      x[t.dataset.extra] = t.dataset.extra === "price" ? num(t.value) : t.value; save(); return render();
    }
    if (t.dataset.price) {
      const key = t.dataset.key, at = t.dataset.price, v = num(t.value), m = marks(p)[key] || {}, pr = Object.assign({}, m.prices);
      const est = Calc.lines(data, calcSettings(p), facts(p), Object.assign({}, marks(p), { [key]: Object.assign({}, m, { prices: {} }) }), guesses(p), []).lines.find(l => l.key === key);
      if (v === undefined || (est && v === est.typical)) delete pr[at]; else pr[at] = v;
      const pick = key === "electrical" || key === "plumbing" ? { level: at === "addons" ? m.level : at }
        : at === "convert" ? { state: "replace", cooling: "window" } : { state: at };  // your price means you have checked it
      setMark(p, key, Object.assign({ prices: pr }, v === undefined ? {} : pick)); return render();
    }
    if (t.dataset.mark) { setMark(p, t.dataset.key, { [t.dataset.mark]: num(t.value) }); return render(); }
    if (t.dataset.fact) { const v = num(t.value), s = ps(p.id); if (v === undefined || v === p.facts[t.dataset.fact]) delete s.facts[t.dataset.fact]; else s.facts[t.dataset.fact] = v; save(); return render(); }
    if (t.dataset.field) { const v = num(t.value); ps(p.id)[t.dataset.field] = v === undefined ? null : v; save(); return render(); }
    if (t.dataset.result) { ps(p.id).result[t.dataset.result] = num(t.value); save(); return; }
    if (t.dataset.setting) { const v = num(t.value); if (v === undefined) delete state.settings[t.dataset.setting]; else state.settings[t.dataset.setting] = v; save(); return render(); }
    if (t.dataset.actChange === "like" && t.value) { const o = find(t.value), f = facts(p); if (f.gla) { ps(p.id).value = Math.round(worth(o) / facts(o).gla * f.gla / 1000) * 1000; save(); } return render(); }
  });

  document.addEventListener("input", e => {
    const t = e.target, p = view.id && find(view.id);
    if (t.dataset.note) { const s = ps(p.id); s.marks[t.dataset.note] = Object.assign({}, marks(p)[t.dataset.note] || {}, { note: t.value }); save(); }
    if (t.dataset.pnote) { ps(p.id).notes[t.dataset.pnote] = t.value; save(); }
  });

  function create() {
    const v = id => document.getElementById(id), address = v("a-address").value.trim();
    if (!address) { alert("Type the address"); return; }
    const f = {};
    ["gla", "beds", "baths", "units", "year_built", "roof_year"].forEach(k => { const n = num(v("a-" + k).value); if (n !== undefined) f[k] = n; });
    f.units = f.units || 1;
    let value = num(v("a-value").value), basis = value ? "your figure" : "";
    const likeId = v("a-like") && v("a-like").value;
    if (!value && likeId && f.gla) { const o = find(likeId); value = Math.round(worth(o) / facts(o).gla * f.gla / 1000) * 1000; basis = `rough: ${o.address.split(",")[0]}'s price per sq ft times this size`; }
    const id = "own-" + Date.now();
    state.own.push({ id, address, source: "quick", facts: f, value: value ? { value, basis } : null, marks: {}, guesses: null, monthly: null, research: [] });
    save(); view = { screen: "prop", id, tab: "check", open: {} }; render();
  }

  async function viewer(p, photoId) {
    const rec = (photoCache[p.id] || []).find(r => r.id === photoId);
    if (!rec) return;
    const div = document.createElement("div");
    div.className = "viewer";
    div.innerHTML = `<img src="${url(rec)}"><div class="bar"><select><option value="">Not sorted</option>${Object.entries(data.items).map(([k, it]) =>
      `<option value="${k}" ${rec.item === k ? "selected" : ""}>${esc(it.label)}</option>`).join("")}</select>
      <button class="btn light" data-v="del">Delete</button><button class="btn" data-v="close">Done</button></div>`;
    document.body.appendChild(div);
    div.addEventListener("click", async e => {
      const b = e.target.closest("[data-v]");
      if (!b) return;
      e.stopPropagation();
      if (b.dataset.v === "del") { if (!confirm("Delete this photo?")) return; await dropPhoto(rec.id); }
      else { const item = div.querySelector("select").value; if (item !== (rec.item || "")) await putPhoto(Object.assign({}, rec, { item })); }
      div.remove(); refreshPhotos(p.id);
    });
  }

  async function share(p, withPhotos) {
    const g = figures(p), s = ps(p.id), slug = p.address.split(",")[0].toLowerCase().replace(/[^a-z0-9]+/g, "-");
    const recs = withPhotos ? (photoCache[p.id] || []) : [];
    const names = recs.map((r, i) => `${slug}-${r.item || "unsorted"}-${i + 1}.jpg`);
    const payload = {
      app: "auction-checklist", data_version: data.version, shared: new Date().toISOString(), id: p.id, address: p.address, source: p.source,
      facts: g.f, facts_changed: s.facts, value: { yours: s.value, analysis: p.value || null, used: g.w },
      marks: marks(p), marks_changed: s.marks, extras: s.extras || [], notes: s.notes, result: s.result,
      settings: g.st, monthly: g.m, liens: s.liens || 0,
      work: g.work.lines.map(l => ({ key: l.key, level: l.level || l.state, guess: !!l.guess, yours: !!l.yours, materials: !!l.materials, low: l.low, typical: l.typical, high: l.high })),
      missing: g.work.missing, bid: { profit_pct: g.st.profit_pct, highest: g.bid, if_costs_run_high: g.worst, with_premium: g.bid && g.bid * (1 + g.st.premium_pct / 100) },
      photos: recs.map((r, i) => ({ file: names[i], item: r.item || null, taken: new Date(r.time).toISOString() })),
    };
    const files = [new File([JSON.stringify(payload, null, 1)], `${slug}-checklist.json`, { type: "application/json" })]
      .concat(recs.map((r, i) => new File([r.blob], names[i], { type: "image/jpeg" })));
    try {
      if (navigator.canShare && navigator.canShare({ files })) { await navigator.share({ files, title: p.address }); return; }
    } catch (e) { if (e.name === "AbortError") return; }
    files.forEach(f => { const a = document.createElement("a"); a.href = URL.createObjectURL(f); a.download = f.name; document.body.appendChild(a); a.click(); a.remove(); });
  }

  if ("serviceWorker" in navigator) navigator.serviceWorker.register("sw.js").catch(() => {});
  if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(() => {});
  getData();
})();
