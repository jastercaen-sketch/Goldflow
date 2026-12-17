// Goldflow trading engine. Pure functions, shared by the website and the collector.
// All money values are in copper (1g = 100s = 10,000c).

export const DEFAULT_SETTINGS = {
  ah_cut: 0.05, deposit_pct: 0.15, relists: 1.5, undercut: 0.01,
  hold_days: 3, min_profit: 20000, min_roi: 0.15, claim_hours: 6,
};
// Flip rules (from how TSM sniper/shopping setups and flipping guides judge a deal):
// only buy at <= 75% of market value, earn at least 30% after fees, never buy more than ~2 days of real sales
// or more than half the usual supply, and skip green gear (random "of the X" suffixes share one price).
export const FLIP = { maxBuyPct: 0.75, minRoi: 0.30, sellDays: 2, maxSupplyShare: 0.5, minSnapshots: 24, failedPosts: 0.5, maxUnits: 20 };
// Never plan more than this many items in one deal: little risk, little handling. Listings are bought whole,
// so a single listing bigger than this is never a deal.

export function normSettings(s = {}) {
  const o = { ...DEFAULT_SETTINGS };
  for (const k of Object.keys(DEFAULT_SETTINGS)) if (s[k] != null && s[k] !== '') o[k] = Number(s[k]);
  return o;
}

const pos = (x) => (x != null && Number(x) > 0 ? Number(x) : null);

// ---------- money ----------
export function splitMoney(c) {
  const neg = c < 0; c = Math.abs(Math.round(c || 0));
  return { neg, g: Math.floor(c / 10000), s: Math.floor((c % 10000) / 100), c: c % 100 };
}
export function fmtMoney(c, { sign = false, short = false } = {}) {
  if (c == null || !isFinite(c)) return '—';
  const m = splitMoney(c);
  const parts = [];
  if (m.g) parts.push(`${m.g.toLocaleString('en-US')}g`);
  if (m.s && !(short && m.g >= 100)) parts.push(`${m.s}s`);
  if ((m.c && !m.g && !(short && m.s >= 10)) || !parts.length) parts.push(`${m.c}c`);
  return (m.neg ? '−' : sign ? '+' : '') + parts.join(' ');
}
// "2g 50s", "2.5g", "250s", "2g50s10c" -> copper
export function parseMoney(str) {
  if (str == null) return null;
  const t = String(str).trim().toLowerCase().replace(/,/g, '');
  if (!t) return null;
  if (/^\d+(\.\d+)?$/.test(t)) return Math.round(Number(t) * 10000); // bare number = gold
  let total = 0, found = false;
  const re = /(\d+(?:\.\d+)?)\s*([gsc])/g; let m;
  while ((m = re.exec(t))) { found = true; total += Number(m[1]) * ({ g: 10000, s: 100, c: 1 })[m[2]]; }
  return found ? Math.round(total) : null;
}

// ---------- prices ----------
// Conservative resale price: the lower of the 7-day and 30-day typical floor.
export function referencePrice(st) {
  const hist = [pos(st?.med7_min), pos(st?.med30_min)].filter(Boolean);
  if (!hist.length) return null;
  return Math.min(...hist);
}

export function depositPerUnit(item, s) {
  return Math.round((Number(item?.sell_price) || 0) * s.deposit_pct * s.relists);
}

const GEAR = /^(weapon|armor)$/i;

// ---------- confidence ----------
export function confidence({ stats, item, qty, ref, floorAfter, firstPrice }, s) {
  const tags = [];
  let c = 0;
  const snaps = Number(stats?.snapshots7) || 0;
  c += 25 * Math.min(1, snaps / 48);
  if (snaps < 12) tags.push('little history');

  const spd = salesPerDay(stats);
  if (spd == null) c += 30 * 0.3;
  else c += 30 * Math.min(1, (spd * s.hold_days) / Math.max(1, qty));
  if (spd != null && spd * s.hold_days < qty) tags.push('slow seller');
  if (spd != null && spd >= 20) tags.push('fast mover');
  if (spd != null && spd < 1) { c -= 10; tags.push('rarely sells'); }

  const vol = stats?.volatility7 == null ? null : Number(stats.volatility7);
  c += 20 * (vol == null ? 0.5 : 1 - Math.min(1, vol / 0.6));
  if (vol != null && vol > 0.45) tags.push('volatile');

  const depth = Number(stats?.avg_auctions7) || 0;
  c += 10 * Math.min(1, depth / 5);
  if (depth < 3) tags.push('thin market');

  const fl = floorAfter == null || !isFinite(floorAfter) ? 0.6 : Math.min(1, floorAfter / ref);
  c += 15 * fl;
  if (floorAfter != null && isFinite(floorAfter) && floorAfter < ref * 0.9) tags.push('competition below avg');

  if (GEAR.test(item?.item_class || '')) { c -= 15; tags.push('gear: check suffix/stats'); }
  if (firstPrice != null && ref && firstPrice < ref * 0.25) { c -= 15; tags.push('too good to be true?'); }
  // with under 12 hours of history nothing can be a confident "buy" yet
  if (snaps < 12) c = Math.min(c, 60);
  return { score: Math.max(0, Math.min(100, Math.round(c))), tags };
}

export function verdictFor(profit, roi, conf, s) {
  if (profit < s.min_profit || roi < s.min_roi) return null;
  if (conf >= 70) return 'buy';
  if (conf >= 50) return 'consider';
  return 'wait';
}
export const VERDICT_TEXT = {
  buy: 'Worth buying',
  consider: 'Worth a look',
  wait: 'High margin, low confidence — wait',
};

// ---------- flip plan ----------
// Market value: the 7-day median of the hourly 10th-percentile price (what the cheap end of the market
// usually costs, like TSM's market value), falling back to the 7-day median floor.
export function marketValue(st) {
  return pos(st?.med7_p10) ?? pos(st?.med7_min);
}
// Real sales per day. Listings that vanish include cancels and reposts, so never believe more than
// half the usual supply sells in a day.
export function salesPerDay(st) {
  const spd = st?.sold_per_day7 == null ? null : Number(st.sold_per_day7);
  if (spd == null) return null;
  const aq = Number(st?.avg_qty7) || 0;
  return aq > 0 ? Math.min(spd, aq * FLIP.maxSupplyShare) : spd;
}
const RANDOM_SUFFIX_GEAR = (item) => GEAR.test(item?.item_class || '') && !/^(RARE|EPIC|LEGENDARY)$/.test(item?.quality || '');

// ladder: current listings for one item, any order: [{unit_price, quantity}]
export function planFlip(ladder, stats, item, settings) {
  const s = normSettings(settings);
  const mv = marketValue(stats);
  if (!mv || !ladder?.length) return null;
  if ((Number(stats?.snapshots7) || 0) < FLIP.minSnapshots) return null; // under a day of history
  if (RANDOM_SUFFIX_GEAR(item)) return null;
  const L = [...ladder].filter((x) => x.unit_price > 0 && x.quantity > 0).sort((a, b) => a.unit_price - b.unit_price);
  const maxBuy = mv * FLIP.maxBuyPct;
  if (!L.length || L[0].unit_price > maxBuy) return null; // nothing cheap enough
  const dep = Math.round((Number(item?.sell_price) || 0) * DEPOSIT_24H * FLIP.failedPosts);
  const spd = salesPerDay(stats);
  const aq = Number(stats?.avg_qty7) || 0;
  let cap = spd == null ? null : spd * FLIP.sellDays;
  if (aq > 0) cap = Math.min(cap ?? Infinity, aq * FLIP.maxSupplyShare);
  if (cap != null) cap = Math.max(1, Math.floor(cap));

  let qty = 0, cost = 0, best = null;
  for (let k = 0; k < L.length && L[k].unit_price <= maxBuy; k++) {
    const l = L[k];
    let take = l.quantity;
    if (qty + take > FLIP.maxUnits) break; // at most 20 items per deal
    if (cap != null && qty + take > cap) {
      if (k > 0) break; // don't buy more than sells in ~2 days
      take = l.quantity;  // a single listing must be bought whole; judged below
    }
    qty += take; cost += l.unit_price * take;
    const floorAfter = k + 1 < L.length ? L[k + 1].unit_price : Infinity;
    const sellPrice = Math.floor(Math.min(mv, floorAfter) * (1 - s.undercut));
    // units beyond what sells in ~2 days are valued at nothing: you would be stuck with them
    const sellable = cap == null ? qty : Math.min(qty, cap);
    const revenue = Math.floor(sellable * sellPrice * (1 - s.ah_cut)) - sellable * dep;
    const profit = revenue - cost;
    if (!best || profit > best.profit) best = { listings: k + 1, qty, cost, maxPrice: l.unit_price, sellPrice, revenue, profit, floorAfter };
  }
  if (!best || best.profit <= 0) return null;
  const roi = best.profit / Math.max(1, best.cost);
  if (roi < FLIP.minRoi) return null;
  const conf = confidence({ stats, item, qty: best.qty, ref: mv, floorAfter: best.floorAfter, firstPrice: L[0].unit_price }, s);
  return {
    kind: 'flip', ...best,
    floorAfter: isFinite(best.floorAfter) ? best.floorAfter : null,
    avgPrice: Math.round(best.cost / best.qty), ref: mv, depositPerUnit: dep,
    roi, confidence: conf.score, tags: conf.tags,
    soldPerDay: spd, daysToSell: spd ? best.qty / spd : null,
    discount: 1 - best.cost / best.qty / mv,
    verdict: verdictFor(best.profit, roi, conf.score, { ...s, min_roi: Math.max(s.min_roi, FLIP.minRoi) }),
  };
}

// Listings below the vendor sell price: buy and sell to any vendor, no risk.
// A real vendor price works as a floor: nobody keeps listing far below it, because a merchant pays more.
// If the market has sat well under it for a day or more, the vendor price in Blizzard's item data is wrong
// (the merchant won't actually pay it), so a vendor flip on it is no deal.
export function vendorPriceReal(stats, vendorPrice) {
  const mv = marketValue(stats);
  if (!mv || (Number(stats?.snapshots7) || 0) < FLIP.minSnapshots) return true;
  return mv >= vendorPrice * 0.9;
}

export function planVendorFlip(ladder, item, settings, stats) {
  const s = normSettings(settings);
  const v = Number(item?.sell_price) || 0;
  if (!v || !ladder?.length) return null;
  if (!vendorPriceReal(stats, v)) return null;
  const L = [];
  for (const x of ladder.filter((y) => y.unit_price > 0 && y.unit_price < v).sort((a, b) => a.unit_price - b.unit_price)) {
    if (L.reduce((a, y) => a + y.quantity, 0) + x.quantity > FLIP.maxUnits) break; // at most 20 items per deal
    L.push(x);
  }
  if (!L.length) return null;
  const qty = L.reduce((a, x) => a + x.quantity, 0);
  const cost = L.reduce((a, x) => a + x.unit_price * x.quantity, 0);
  const profit = qty * v - cost;
  if (profit < Math.max(100, s.min_profit / 4)) return null;
  return {
    kind: 'vendor', listings: L.length, qty, cost, maxPrice: L[L.length - 1].unit_price,
    sellPrice: v, revenue: qty * v, profit, roi: profit / cost, avgPrice: Math.round(cost / qty),
    confidence: 95, tags: ['sell to vendor'], verdict: 'buy', ref: v, depositPerUnit: 0,
  };
}

// ---------- conversions ----------
// Items anyone can combine or split by right-clicking, at a fixed ratio (no profession needed).
const ESSENCES = [
  ['Magic', 10938, 10939], ['Astral', 10998, 11082], ['Mystic', 11134, 11135],
  ['Nether', 11174, 11175], ['Eternal', 16202, 16203],
];
export const CONVERSIONS = ESSENCES.flatMap(([n, lesser, greater]) => [
  { from: lesser, to: greater, inQty: 3, outQty: 1, verb: 'combine', fromName: `Lesser ${n} Essence`, toName: `Greater ${n} Essence` },
  { from: greater, to: lesser, inQty: 1, outQty: 3, verb: 'split', fromName: `Greater ${n} Essence`, toName: `Lesser ${n} Essence` },
]);

// Buy the cheap form, convert it, sell the other form.
// srcLadder: listings of what you buy; dstLadder/dstStats/dstItem: what you sell.
export function planConversion(srcLadder, dstLadder, dstStats, dstItem, conv, settings) {
  const s = normSettings(settings);
  const ref = referencePrice(dstStats);
  if (!ref || !srcLadder?.length) return null;
  const D = (dstLadder || []).filter((x) => x.unit_price > 0 && x.quantity > 0);
  const dstFloor = D.length ? Math.min(...D.map((x) => x.unit_price)) : Infinity;
  const sellPrice = Math.floor(Math.min(ref, dstFloor) * (1 - s.undercut));
  const dep = depositPerUnit(dstItem, s);
  const netOut = Math.floor(sellPrice * (1 - s.ah_cut)) - dep;
  if (netOut <= 0) return null;
  const L = srcLadder.filter((x) => x.unit_price > 0 && x.quantity > 0).sort((a, b) => a.unit_price - b.unit_price);
  const spd = dstStats?.sold_per_day7 == null ? null : Number(dstStats.sold_per_day7);
  const cap = spd == null ? null : Math.max(conv.outQty, spd * s.hold_days);
  const breakEven = (netOut * conv.outQty) / conv.inQty; // most you can pay per unit bought
  let qty = 0, cost = 0, best = null;
  for (let k = 0; k < L.length; k++) {
    const l = L[k];
    if (l.unit_price >= breakEven) break;
    if (qty + l.quantity > FLIP.maxUnits) break; // at most 20 items per deal
    const outs = Math.floor((qty + l.quantity) / conv.inQty) * conv.outQty;
    if (cap != null && k > 0 && outs > cap) break;
    qty += l.quantity; cost += l.unit_price * l.quantity;
    const revenue = outs * netOut;
    const profit = revenue - cost;
    if (outs > 0 && (!best || profit > best.profit)) best = { listings: k + 1, qty, cost, maxPrice: l.unit_price, outs, revenue, profit };
  }
  if (!best || best.profit <= 0) return null;
  const roi = best.profit / Math.max(1, best.cost);
  const conf = confidence({ stats: dstStats, item: dstItem, qty: best.outs, ref, floorAfter: isFinite(dstFloor) ? dstFloor : null,
    firstPrice: (L[0].unit_price * conv.inQty) / conv.outQty }, s);
  return {
    kind: 'convert', ...best, sellPrice, ref, depositPerUnit: dep, netOut,
    avgPrice: Math.round(best.cost / best.qty), floorAfter: isFinite(dstFloor) ? dstFloor : null,
    convert: { to: conv.to, toName: conv.toName, fromName: conv.fromName, verb: conv.verb, inQty: conv.inQty, outQty: conv.outQty },
    leftover: best.qty % conv.inQty,
    roi, confidence: conf.score, tags: [conv.verb === 'combine' ? 'combine' : 'split', ...conf.tags],
    soldPerDay: spd, daysToSell: spd ? best.outs / spd : null,
    discount: 1 - (L[0].unit_price * conv.inQty) / conv.outQty / ref,
    verdict: verdictFor(best.profit, roi, conf.score, s),
  };
}

// ---------- standout deals ----------
// A star: a confident "buy" bought at well under market value with a big return.
export function isStar(plan, verdict) {
  if (!plan || verdict !== 'buy') return false;
  if (plan.kind === 'vendor') return plan.roi >= 0.5;
  return (plan.confidence ?? 0) >= 80 && plan.roi >= 0.5 && (plan.discount ?? 0) >= 0.35;
}

// ---------- budget ----------
// Trim a buy plan to what fits in a budget (whole listings only) and re-price it:
// buying fewer listings means undercutting a cheaper remaining listing.
export function fitBudget(plan, budget, settings) {
  if (!plan || !budget || plan.cost <= budget) return plan;
  const s = normSettings(settings);
  const buys = plan.buys || [];
  let qty = 0, cost = 0, k = 0;
  while (k < buys.length && cost + buys[k].unit_price * buys[k].quantity <= budget) {
    qty += buys[k].quantity; cost += buys[k].unit_price * buys[k].quantity; k++;
  }
  if (!k || k >= buys.length) return null;
  let sellPrice, revenue;
  let outs = null;
  if (plan.kind === 'vendor') { sellPrice = plan.sellPrice; revenue = qty * sellPrice; }
  else if (plan.kind === 'convert') {
    sellPrice = plan.sellPrice; outs = Math.floor(qty / plan.convert.inQty) * plan.convert.outQty;
    revenue = outs * plan.netOut;
  } else {
    sellPrice = Math.floor(Math.min(plan.ref, buys[k].unit_price) * (1 - s.undercut));
    revenue = Math.floor(qty * sellPrice * (1 - s.ah_cut)) - qty * (plan.depositPerUnit || 0);
  }
  const profit = revenue - cost;
  if (profit <= 0) return null;
  return {
    ...plan, listings: k, qty, cost, maxPrice: buys[k - 1].unit_price, avgPrice: Math.round(cost / qty),
    sellPrice, revenue, profit, roi: profit / cost, floorAfter: plan.kind === 'flip' ? buys[k].unit_price : plan.floorAfter,
    ...(outs != null ? { outs, leftover: qty % plan.convert.inQty } : {}),
    daysToSell: plan.soldPerDay ? (outs ?? qty) / plan.soldPerDay : null, buys: buys.slice(0, k), trimmed: true,
  };
}
// With a small purse, a deal is worth showing if it earns at least min_roi of the budget (never less than 20s).
export function budgetMinProfit(budget, settings) {
  const s = normSettings(settings);
  return budget ? Math.min(s.min_profit, Math.max(2000, Math.round(budget * s.min_roi))) : s.min_profit;
}

// ---------- my bags ----------
// Faction AH, 24h post: the deposit is 60% of the vendor price for the whole listing, at least 1s (WoW Forever).
// You get it back if it sells; an expired post loses it. So every failed post raises your break-even price.
export const DEPOSIT_24H = 0.6, MIN_DEPOSIT = 100;
export function postDeposit(sellPrice, qty) {
  return Math.max(MIN_DEPOSIT, Math.round((Number(sellPrice) || 0) * DEPOSIT_24H * Math.max(1, Number(qty) || 1)));
}
// Lowest price each that still breaks even if the stack sells on post 1..n.
export function breakEven({ quantity, unit_price, sell_price }, settings, n = 5) {
  const s = normSettings(settings);
  const q = Math.max(1, Number(quantity) || 1);
  const dep = postDeposit(sell_price, q);
  const cost = (Number(unit_price) || 0) * q;
  return Array.from({ length: n }, (_, k) => ({
    post: k + 1, lost: k * dep, deposit: dep,
    each: Math.ceil((cost + k * dep) / (q * (1 - s.ah_cut))),
  }));
}

// ---------- crafting ----------
// priceOf(itemId) -> item_market row (or undefined)
export function craftQuote(recipe, priceOf, settings, { crafts = 1 } = {}) {
  const s = normSettings(settings);
  const missing = [];
  let cost = 0, rawValue = 0;
  const reagents = (recipe.reagents || []).map((rg) => {
    const m = rg.item_id ? priceOf(rg.item_id) : null;
    let unit = null, from = '';
    if (rg.source === 'vendor' && rg.vendor_price != null) { unit = Number(rg.vendor_price); from = 'vendor'; }
    else if (m) {
      unit = pos(m.cur_p10) ?? pos(m.cur_min) ?? pos(m.med7_min);
      from = pos(m.cur_p10) ? 'AH now' : pos(m.cur_min) ? 'AH now' : '7-day avg';
    }
    if (unit == null) missing.push(rg.item_name);
    const line = unit == null ? null : unit * rg.quantity;
    cost += line || 0;
    // what these reagents would fetch if sold raw instead
    let raw = 0;
    if (rg.source !== 'vendor' && m) {
      const ref = referencePrice(m) ?? pos(m.cur_min);
      if (ref) raw = (ref * (1 - s.undercut) * (1 - s.ah_cut) - depositPerUnit(m, s)) * rg.quantity;
    }
    rawValue += Math.max(0, raw);
    return { ...rg, market: m, unit, from, line };
  });

  const pm = recipe.product_item_id ? priceOf(recipe.product_item_id) : null;
  let sellUnit = null;
  if (pm) {
    const cands = [referencePrice(pm), pos(pm.cur_min)].filter(Boolean);
    if (cands.length) sellUnit = Math.floor(Math.min(...cands) * (1 - s.undercut));
  }
  if (sellUnit == null) missing.push(recipe.product_name + ' (product price)');
  const yieldQty = Number(recipe.yield) || 1;
  const netUnit = sellUnit == null ? null : Math.floor(sellUnit * (1 - s.ah_cut)) - depositPerUnit(pm, s);
  const revenue = netUnit == null ? null : netUnit * yieldQty;
  const profit = revenue == null || missing.length ? null : revenue - cost;
  const spd = pm?.sold_per_day7 == null ? null : Number(pm.sold_per_day7);
  let conf = null;
  if (pm && profit != null) {
    conf = confidence({ stats: pm, item: pm, qty: yieldQty * crafts, ref: referencePrice(pm) || sellUnit, floorAfter: null }, s);
  }
  return {
    reagents, missing, cost, sellUnit, netUnit, revenue, profit, yieldQty,
    margin: profit != null && cost > 0 ? profit / cost : null,
    rawValue, conversionGain: revenue != null ? revenue - rawValue : null,
    craftsPerDay: spd != null ? spd / yieldQty : null,
    confidence: conf?.score ?? null, tags: conf?.tags ?? [],
    // judge a realistic batch: what the market absorbs in a day (1..20 crafts)
    verdict: profit != null && conf ? verdictFor(profit * Math.max(crafts, Math.min(20, Math.max(1, Math.floor((spd ?? 1) / yieldQty)))), profit / Math.max(1, cost), conf.score, s) : null,
    product: pm,
  };
}

// Cost of buying `qty` units by walking the cheapest listings.
export function ladderCost(ladder, qty) {
  const L = [...(ladder || [])].sort((a, b) => a.unit_price - b.unit_price);
  let need = qty, cost = 0, maxPrice = 0;
  for (const l of L) {
    if (need <= 0) break;
    const take = Math.min(need, l.quantity);
    cost += take * l.unit_price; need -= take; maxPrice = l.unit_price;
  }
  return { cost, maxPrice, short: Math.max(0, need) };
}

// ---------- ledger ----------
// Average-cost inventory and realised profit per member.
export function ledger(transactions) {
  const tx = [...(transactions || [])].sort((a, b) => new Date(a.occurred_at) - new Date(b.occurred_at));
  const users = {};
  const U = (id) => (users[id] ||= { realized: 0, spent: 0, earned: 0, fees: 0, items: {}, events: [] });
  for (const t of tx) {
    const u = U(t.user_id);
    const key = t.item_id ?? `name:${t.item_name}`;
    const it = (u.items[key] ||= { item_id: t.item_id, item_name: t.item_name, qty: 0, cost: 0 });
    const q = Number(t.quantity) || 0, p = Number(t.unit_price) || 0, fee = Number(t.fee) || 0;
    const avg = it.qty > 0 ? it.cost / it.qty : 0;
    let delta = 0;
    switch (t.kind) {
      case 'buy': it.qty += q; it.cost += q * p; u.spent += q * p; break;
      case 'craft_make': it.qty += q; it.cost += q * p; break;
      case 'craft_use': { const take = Math.min(q, it.qty); it.cost -= take * avg; it.qty -= take; break; }
      case 'sell': {
        const basis = Math.min(q, it.qty) * avg;
        delta = q * p - fee - basis;
        it.cost -= basis; it.qty = Math.max(0, it.qty - q);
        u.earned += q * p; u.fees += fee; break;
      }
      case 'fee': delta = -fee; u.fees += fee; break;
      case 'adjust': it.qty += q; it.cost += q * p; break;
    }
    if (it.qty <= 1e-9) { it.qty = 0; it.cost = 0; }
    if (delta) { u.realized += delta; u.events.push({ at: t.occurred_at, delta }); }
  }
  return users;
}
