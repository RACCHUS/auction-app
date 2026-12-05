/* Repair prices and the highest bid, offline. The same rules as valuation/repairs.py and valuation/bid.py,
   fed by data.json, which build.py makes from the workspace. tests/test_field_app.py checks they agree. */
(function (root) {
  "use strict";

  // Python rounds halves to even; match it so prices agree to the dollar.
  function roundEven(x) {
    const f = Math.floor(x), d = x - f;
    if (Math.abs(d - 0.5) < 1e-9) return f % 2 === 0 ? f : f + 1;
    return Math.round(x);
  }
  function near(v) {
    const step = v < 1000 ? 50 : v < 10000 ? 100 : 500;
    return roundEven(v / step) * step;
  }
  const floor500 = v => Math.floor(Math.max(v, 0) / 500 + 1e-9) * 500;
  const KEYS = ["low", "typical", "high"];

  function count(facts, per) {
    const k = v => (typeof v === "number" && v) ? v : null;
    const units = k(facts.units) || 1;
    return {
      sqft: k(facts.gla), bathroom: k(facts.baths), home: units, job: 1, load: 1,
      room: k(facts.beds) ? facts.beds + 2 * units : null,
    }[per] || null;
  }

  // Whether you usually do this job yourselves (OUR_WORK).
  function usual(data, key, level) {
    const our = data.our_work;
    return Object.prototype.hasOwnProperty.call(our, key) && (our[key] === null || our[key].indexOf(level) >= 0);
  }

  function table(data, key) {
    const t = data.items[key] || {};
    if (key === "electrical") return t.levels || {};
    if (key === "plumbing") return Object.assign({}, t.levels || {}, t.addons || {});
    return t.levels || {};
  }

  /* One kind of work at one level: low, typical and high, or null with what is missing.
     labor: "ours" or "paid" chosen for this item, else the usual split under settings.labor. */
  function estimate(data, settings, facts, key, level, amount, labor) {
    const hired = table(data, key)[level];
    if (!hired) return null;
    let materials = labor ? labor === "ours" : (usual(data, key, level) && settings.labor === "ours");
    let each = hired, fallback = false;
    if (materials) {
      if (hired.materials) each = Object.assign({ per: hired.per }, hired.materials);
      else { fallback = true; materials = false; }
    }
    let factor = { low: 1, typical: 1, high: 1 };
    const roof = key === "roof" && level === "replace" ? settings.roof_type : null;
    if (roof === "metal" && data.items.roof.metal) factor = data.items.roof.metal;
    const n = amount || count(facts, each.per || hired.per);
    const out = { per: each.per || hired.per, amount: n, materials, fallback, roof };
    if (!n) return Object.assign(out, { typical: null, needs: data.per_names[out.per] });
    KEYS.forEach(k => { out[k] = near(each[k] * factor[k] * n); });
    return out;
  }

  function sum(parts) {
    if (!parts.length || parts.some(p => !p || p.typical === null)) return null;
    const out = {};
    KEYS.forEach(k => { out[k] = parts.reduce((s, p) => s + p[k], 0); });
    return out;
  }

  function electrical(data, settings, facts, level, circuits, homes, labor) {
    const one = (l, n) => estimate(data, settings, facts, "electrical", l, n, labor);
    const parts = [one(level, (level === "panel" || level === "panels") ? homes : null)];
    if (level === "rewire") parts.push(one("panels", homes));
    if (circuits) parts.push(one("circuit", circuits));
    return sum(parts);
  }

  function plumbing(data, settings, facts, level, addons, homes, labor) {
    const one = (l, n) => estimate(data, settings, facts, "plumbing", l, n, labor);
    const parts = (level ? [one(level, level === "repipe" ? homes : null)] : []).concat((addons || []).map(a => one(a, null)));
    return sum(parts);
  }

  function ducts(data, facts) {
    const d = data.items.ac.ducts, n = count(facts, "sqft");
    if (!n) return null;
    const out = {};
    KEYS.forEach(k => { out[k] = near(d[k] * n); });
    return out;
  }

  /* What a property's guessed systems likely need from the year built alone, for a home typed in the app.
     Homes from the workspace carry the workspace's guesses, which also use permits. */
  function guesses(data, facts, year) {
    const rules = data.guess_rules, built = facts.year_built, out = {};
    ["roof", "ac", "water_heater"].forEach(key => {
      const life = rules[key].life_years, name = rules[key].name;
      if (key === "roof" && facts.roof_year) {
        out[key] = year - facts.roof_year < life ? { level: null, why: `the roof is from ${facts.roof_year}, within the ${life} years one usually lasts in Florida` }
          : { level: "replace", why: `the roof is from ${facts.roof_year}, past the ${life} years one usually lasts in Florida` };
        return;
      }
      if (!built) { out[key] = { level: null, why: "" }; return; }
      out[key] = year - built < life ? { level: null, why: `built in ${built}, within the ${life} years a ${name} usually lasts in Florida` }
        : { level: "replace", why: `built in ${built}, no ${name} permit checked` };
    });
    const e = rules.electrical;
    if (built && year - built < e.panel_life_years) out.electrical = { level: "repairs", why: `built in ${built}, so its panels are within their usual ${e.panel_life_years}-year life` };
    else if (built && built < e.knob_and_tube_before) out.electrical = { level: "rewire", why: `built in ${built}, when knob-and-tube wiring was common` };
    else out.electrical = { level: data.settings.electrical_default, why: "your usual guess" };
    const p = rules.plumbing;
    if (built && p.polybutylene_from <= built && built <= p.polybutylene_to) out.plumbing = { level: "repipe", why: `built in ${built}, when polybutylene pipe was used; look at the pipes` };
    else if (built && built < p.galvanized_before) out.plumbing = { level: "repipe", why: `built in ${built}, when galvanized pipe and cast iron drains were common; look at the pipes` };
    else if (built && year - built < p.pipe_life_years) out.plumbing = { level: "repairs", why: `built in ${built}, so its pipes are within their usual ${p.pipe_life_years}-year life` };
    else out.plumbing = { level: data.settings.plumbing_default, why: "your usual guess" };
    return out;
  }

  const GUESSED = ["roof", "ac", "water_heater"];
  const FINE = "fine";

  /* The work lines for a property: what you marked, and the guesses for systems not yet checked.
     marks[key] = {state: "fine"|"repair"|"replace", amount, cost, prices: {level: your price}, labor, level (electrical, plumbing), circuits, homes, addons, cooling} */
  function lines(data, settings, facts, marks, guess, extras) {
    const out = [], missing = [];
    const label = key => data.items[key].label;
    const push = (key, how, priced, extra, level) => {
      const mine = ((marks[key] || {}).prices || {})[level];
      if (typeof mine === "number" && mine >= 0) {  // your exact price for this job replaces the estimate
        out.push(Object.assign({ key, label: label(key), how: "your price", low: mine, typical: mine, high: mine, yours: true }, extra || {}));
        return;
      }
      if (!priced) { missing.push(`${label(key)}: enter your cost`); return; }
      if (priced.typical === null) { missing.push(`${label(key)}: enter the number of ${priced.needs}, or your cost`); return; }
      out.push(Object.assign({ key, label: label(key), how, low: priced.low, typical: priced.typical, high: priced.high, materials: !!priced.materials }, extra || {}));
    };
    Object.keys(data.items).forEach(key => {
      const m = marks[key] || {};
      if (typeof m.cost === "number" && m.cost >= 0 && m.state !== FINE && (m.state || m.level || key === "other")) {
        if (m.state || (m.level && m.level !== "none") || m.cost) out.push({ key, label: label(key), how: "your figure", low: m.cost, typical: m.cost, high: m.cost, yours: true });
        return;
      }
      if (key === "electrical") {
        let level = m.level || (m.state === "replace" ? "rewire" : null), isGuess = false;
        if (m.state === FINE || level === "none") return;
        if (!level) { level = guess.electrical.level; isGuess = true; }
        if (!level || level === "none") return;
        push(key, level, electrical(data, settings, facts, level, m.circuits || 0, m.homes || null, m.labor), { level, guess: isGuess, why: isGuess ? guess.electrical.why : "" }, level);
        return;
      }
      if (key === "plumbing") {
        let level = m.level || (m.state === "replace" ? "repipe" : null), isGuess = false;
        const addons = m.addons || [];
        if (m.state === FINE || level === "none") level = null;
        else if (!level) { level = guess.plumbing.level; isGuess = true; }
        if (!level && !addons.length) return;
        push(key, [level, ...addons].filter(Boolean).join(", "), plumbing(data, settings, facts, level, addons, m.homes || null, m.labor), { level, guess: isGuess, why: isGuess ? guess.plumbing.why : "" }, level || "addons");
        return;
      }
      if (GUESSED.indexOf(key) >= 0) {
        let level = m.state, isGuess = false;
        if (key === "ac" && m.cooling === "window" && level !== FINE) level = "convert";
        if (level === FINE) return;
        if (!level) {
          level = guess[key] && guess[key].level; isGuess = true;
          if (level === "convert" && m.cooling === "central") level = "replace";
        }
        if (!level) return;
        if (level === "convert") {
          const unit = estimate(data, settings, facts, "ac", "replace", m.amount, m.labor), duct = ducts(data, facts);
          push(key, "window units to central air", unit && unit.typical !== null && duct ? Object.assign({}, unit, sum([unit, duct])) : null,
            { state: "replace", level: "convert", guess: isGuess, why: isGuess ? guess[key].why : "" }, "convert");
          return;
        }
        push(key, level, estimate(data, settings, facts, key, level, m.amount, m.labor), { state: level, guess: isGuess, why: isGuess ? guess[key].why : "" }, level);
        return;
      }
      if (m.state !== "repair" && m.state !== "replace") return;
      push(key, m.state, estimate(data, settings, facts, key, m.state, m.amount, m.labor), { state: m.state }, m.state);
    });
    (extras || []).forEach((x, i) => {  // your own items, each with its price
      if (typeof x.price === "number" && x.price > 0)
        out.push({ key: "extra", index: i, label: x.name || "Other item", how: "your price", low: x.price, typical: x.price, high: x.price, yours: true });
    });
    const total = {};
    KEYS.forEach(k => { total[k] = out.reduce((s, l) => s + l[k], 0); });
    return Object.assign({ lines: out, missing }, total);
  }

  /* The most to pay, rounded down to $500. With Sterling, premium_pct goes on top of the bid. */
  function bid(settings, worth, cost, monthly, profitPct, keep) {
    const extra = 1 + (settings.contingency_pct || 0) / 100;
    let net = worth - cost * extra - (settings.liens || 0);
    if (!keep) net -= worth * ((settings.selling_pct + profitPct) / 100) + settings.holding_months * monthly;
    const price = net / (1 + ((settings.closing_pct || 0) + (settings.premium_pct || 0)) / 100);
    return price < 1 ? 0 : floor500(price);
  }

  const api = { near, count, estimate, electrical, plumbing, guesses, lines, bid, usual, floor500 };
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  else root.Calc = api;
})(this);
