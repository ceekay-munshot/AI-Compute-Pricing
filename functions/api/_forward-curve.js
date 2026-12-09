/**
 * Polymarket-implied forward curve for Nvidia GPU rental prices.
 *
 * WHAT THIS COMPUTES
 * Polymarket lists, per GPU per month, a ladder of binary "Above $X" markets on
 * the monthly-average Ornn Compute Price Index (OCPI). Each rung's Yes price is
 * the market's probability P(S > K) that the month's average settles above the
 * strike K — i.e. the ladder IS a sampled survival function of the settlement
 * price S. Aggregating one month's ladder into a single number gives the
 * "Polymarket-implied Rental Price" (PIRP) for that month; the strip of monthly
 * PIRPs out to the furthest month Polymarket lists (Dec 2028 as of late 2026,
 * rolling forward as new months are listed) is the implied forward curve — a
 * yield curve for compute.
 *
 * WHY THIS FILE EXPORTS NO onRequest HANDLER
 * Same reason as _edge-cache.js / _gpu-price-basis.js: a leading underscore does
 * NOT keep a Pages Function private (functions/_payload.json.js is routed). What
 * keeps this module unroutable is that it exports no onRequest*; preserve that.
 * It holds only pure functions so the arithmetic can be unit-tested without a
 * network or a KV binding — gpu-forward-curve.js does the fetching and calls in.
 *
 * NEVER FABRICATE
 * Every number here is derived from a real rung, or it is null. A month whose
 * ladder does not bracket the median is returned with median:null and is not
 * plotted — we do not extrapolate a point out of thin rungs. See computeForwardCurve.
 */

const MONTH_NAMES = [
  '', 'january', 'february', 'march', 'april', 'may', 'june',
  'july', 'august', 'september', 'october', 'november', 'december',
];
const MONTH_SHORT = [
  '', 'Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun',
  'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec',
];

/**
 * The GPUs this view covers. `ornn` is the gpu_type string Ornn uses (note the
 * "SXM" suffix on H100 and the unit is USD/GPU-hour, stated only in Ornn's
 * prose, not the JSON). `pm` is the lowercase token in the Polymarket slug
 * `{pm}-average-rental-price-in-{month}-{year}`. `label` matches the naming
 * the rest of the GPU tab uses.
 */
export const GPU_MAP = {
  H100: { ornn: 'H100 SXM', pm: 'h100', label: 'Nvidia H100', gd: 'nvidia-h100' },
  H200: { ornn: 'H200', pm: 'h200', label: 'Nvidia H200', gd: 'nvidia-h200' },
  B200: { ornn: 'B200', pm: 'b200', label: 'Nvidia B200', gd: 'nvidia-b200' },
  // GetDeploying tracks GB200, not B300 — no comparable actual for B300, so `gd`
  // is null and the actual line is simply omitted for it.
  B300: { ornn: 'B300', pm: 'b300', label: 'Nvidia B300', gd: null },
};

export const FORWARD_GPUS = Object.keys(GPU_MAP);

/**
 * NO FIXED END DATE. The months come from Polymarket's own listing (the GPU's
 * series, see eventsFromSeries), so a month Polymarket adds later — Dec 2029,
 * Dec 2030 — appears on its own, and the curve keeps rolling forward as time
 * passes. A hard-coded "Dec 2028" end would have emptied the curve in 2029.
 *
 * FALLBACK_HORIZON_YEARS only bounds the slow per-slug fallback, used when the
 * series listing cannot be read: it probes from the current month through
 * December of (current year + this many years). Two years keeps the probe at
 * ≤ 36 slugs, inside the Workers subrequest budget, and still reaches every
 * month Polymarket lists today.
 */
export const FALLBACK_HORIZON_YEARS = 2;

/** The last {year, month} the per-slug fallback probes, relative to `now`. */
export function fallbackHorizon(now) {
  const d = now || new Date();
  return { year: d.getUTCFullYear() + FALLBACK_HORIZON_YEARS, month: 12 };
}

/** "YYYY-MM" of the month `now` falls in (UTC). */
export function currentMonthId(now) {
  const d = now || new Date();
  return monthId(d.getUTCFullYear(), d.getUTCMonth() + 1);
}

/**
 * Confidence thresholds. A month is `confident` only when its ladder brackets
 * the whole distribution — small mass above the top rung AND below the bottom
 * rung — and carries enough strikes. This is exactly the far-dated case the
 * brief warns about: when the top strike still has meaningfully high Yes-prob,
 * the mass sitting above it makes the trapezoidal MEAN unreliable (it ignores
 * that tail), so the MEDIAN is used as the plotted value and the month is
 * flagged. Measured live: H100 Dec-2028 top rung ($13) still at p≈0.125 gives
 * mean≈$3.67 against a robust median≈$1.97.
 */
export const DEFAULT_CONFIDENCE = {
  topRungMaxP: 0.10, // mass above the highest strike must be ≤ this
  botRungMinP: 0.90, // Yes-prob at the lowest strike must be ≥ this
  minStrikes: 4,
};

/** Parse a JSON-encoded array string like "[\"0.51\",\"0.49\"]" → ["0.51","0.49"]. */
export function safeJsonArray(value) {
  if (Array.isArray(value)) return value;
  if (typeof value !== 'string') return null;
  try {
    const v = JSON.parse(value);
    return Array.isArray(v) ? v : null;
  } catch {
    return null;
  }
}

/**
 * The strike K of a rung, parsed from `groupItemTitle` ("Above $9.40" → 9.40),
 * falling back to `question`. `groupItemThreshold` is a ROW INDEX, not the
 * price — never use it. Handles thousands separators ("$1,250") and bare-dollar
 * strikes ("$36").
 */
export function parseStrike(market) {
  if (!market) return null;
  const srcs = [market.groupItemTitle, market.question];
  for (const src of srcs) {
    if (typeof src !== 'string' || !src) continue;
    // Prefer a $-prefixed number so a stray year/month in the question text is
    // not mistaken for the strike.
    const dollar = /\$\s*([0-9]+(?:,[0-9]{3})*(?:\.[0-9]+)?)/.exec(src);
    const m = dollar || /([0-9]+(?:,[0-9]{3})*(?:\.[0-9]+)?)/.exec(src);
    if (m) {
      const n = parseFloat(m[1].replace(/,/g, ''));
      if (isFinite(n)) return n;
    }
  }
  return null;
}

/**
 * The Yes probability P(S > K) of a rung. `outcomePrices` is a JSON-encoded
 * string "[\"0.51\",\"0.49\"]"; `outcomes` is likewise "[\"Yes\",\"No\"]". Yes
 * is conventionally index 0 but we resolve it by label so a reordered pair
 * cannot silently flip the probability.
 */
export function parseYesProb(market) {
  if (!market) return null;
  const prices = safeJsonArray(market.outcomePrices);
  if (!prices || !prices.length) return null;
  const outcomes = safeJsonArray(market.outcomes);
  let yi = 0;
  if (outcomes && outcomes.length) {
    const idx = outcomes.findIndex(o => /^\s*yes\s*$/i.test(String(o)));
    if (idx >= 0) yi = idx;
  }
  const p = parseFloat(prices[yi]);
  if (!isFinite(p)) return null;
  return Math.min(1, Math.max(0, p));
}

/** Volume of a rung as a number (`volumeNum` if present, else `volume`). */
export function marketVolume(market) {
  if (!market) return 0;
  const v = Number(market.volumeNum != null ? market.volumeNum : market.volume);
  return isFinite(v) ? v : 0;
}

/**
 * Turn an event's `markets` array into a cleaned ladder: `{K, p, volume}` sorted
 * ascending by strike, with
 *   - duplicate strikes collapsed (higher-volume rung kept),
 *   - Yes-prob clamped to be monotonically NON-INCREASING in K. P(S>K) can only
 *     fall as K rises; a rung that sits above its lower-strike neighbour is
 *     market noise (a thin/crossed book) and is clamped down to it. We clamp
 *     rather than drop so the strike grid stays intact for the crossings; a
 *     zero-volume crossed rung thus contributes no information but removes no
 *     strike either.
 */
export function buildLadder(markets) {
  const raw = [];
  for (const m of markets || []) {
    const K = parseStrike(m);
    const p = parseYesProb(m);
    if (K == null || p == null) continue;
    raw.push({ K, p, volume: marketVolume(m) });
  }
  raw.sort((a, b) => a.K - b.K);

  const dedup = [];
  for (const r of raw) {
    const prev = dedup[dedup.length - 1];
    if (prev && prev.K === r.K) {
      if (r.volume > prev.volume) dedup[dedup.length - 1] = r;
    } else {
      dedup.push({ ...r });
    }
  }

  for (let i = 1; i < dedup.length; i++) {
    if (dedup[i].p > dedup[i - 1].p) dedup[i].p = dedup[i - 1].p;
  }
  return dedup;
}

/**
 * The strike K where the survival function p(K) crosses `target`, by linear
 * interpolation between the two bracketing rungs. p is non-increasing in K, so
 * we look for the first adjacent pair with p_i ≥ target ≥ p_{i+1}. Returns null
 * when the ladder never brackets `target` (target above the lowest strike's p,
 * or below the highest strike's p) — we do NOT extrapolate past the rungs.
 */
export function crossingStrike(ladder, target) {
  if (!ladder || ladder.length < 2) return null;
  for (let i = 0; i < ladder.length - 1; i++) {
    const a = ladder[i];
    const b = ladder[i + 1];
    if (a.p >= target && b.p <= target) {
      const denom = a.p - b.p;
      const f = denom > 0 ? (a.p - target) / denom : 0;
      return a.K + f * (b.K - a.K);
    }
  }
  return null;
}

/**
 * Trapezoidal estimate of E[S], treating p as the survival function P(S>K) and
 * assuming p≈1 at and below the lowest strike:
 *
 *   E[S] ≈ K_min + Σ_i (K_{i+1} − K_i)·p_i
 *
 * The tail above the highest strike is ignored, so this is biased when the top
 * rung still carries mass — which is precisely why the mean is flagged
 * unreliable for far-dated months and the median is plotted instead.
 */
export function trapezoidalMean(ladder) {
  if (!ladder || ladder.length < 2) return null;
  let e = ladder[0].K; // K_min · (p≈1 below it)
  for (let i = 0; i < ladder.length - 1; i++) {
    e += (ladder[i + 1].K - ladder[i].K) * ladder[i].p;
  }
  return e;
}

function round(n, dp = 2) {
  if (n == null || !isFinite(n)) return null;
  const f = Math.pow(10, dp);
  return Math.round(n * f) / f;
}

/**
 * Reduce one cleaned ladder to a curve point:
 *   median — strike where p crosses 0.5 (the plotted value; matches Polymarket)
 *   p25    — lower edge of the middle-50% band: strike where p crosses 0.75
 *   p75    — upper edge: strike where p crosses 0.25
 *   mean   — trapezoidal E[S] (unreliable far out; kept for near/confident months)
 *   confident — the ladder brackets the whole distribution with enough strikes
 *   reason    — why not, when confident is false
 */
export function summarizeLadder(ladder, opts = {}) {
  const cfg = { ...DEFAULT_CONFIDENCE, ...opts };
  const nStrikes = ladder ? ladder.length : 0;
  const volume = ladder ? ladder.reduce((s, r) => s + (r.volume || 0), 0) : 0;
  if (!ladder || ladder.length < 2) {
    return {
      median: null, mean: null, p25: null, p75: null,
      nStrikes, volume: Math.round(volume),
      topRungP: null, botRungP: null, confident: false,
      reason: 'too few strikes',
    };
  }
  const median = crossingStrike(ladder, 0.5);
  const p25 = crossingStrike(ladder, 0.75);
  const p75 = crossingStrike(ladder, 0.25);
  const mean = trapezoidalMean(ladder);
  const topRungP = ladder[ladder.length - 1].p;
  const botRungP = ladder[0].p;

  const reasons = [];
  if (nStrikes < cfg.minStrikes) reasons.push('few strikes');
  if (topRungP > cfg.topRungMaxP) reasons.push('mass above top strike');
  if (botRungP < cfg.botRungMinP) reasons.push('mass below bottom strike');
  if (median == null) reasons.push('median not bracketed');

  return {
    median: round(median),
    mean: round(mean),
    p25: round(p25),
    p75: round(p75),
    nStrikes,
    volume: Math.round(volume),
    topRungP: round(topRungP, 4),
    botRungP: round(botRungP, 4),
    confident: reasons.length === 0,
    reason: reasons.length ? reasons.join('; ') : null,
  };
}

/**
 * Every {year, month} from a start month through an end month, inclusive. Used
 * by the per-slug fallback to enumerate slugs from the current month out to
 * fallbackHorizon().
 */
export function enumerateMonths(startYear, startMonth, endYear, endMonth) {
  const out = [];
  let y = startYear;
  let m = startMonth;
  // Guard against a bad range running away.
  let guard = 0;
  while ((y < endYear || (y === endYear && m <= endMonth)) && guard < 1000) {
    out.push({ year: y, month: m });
    m += 1;
    if (m > 12) { m = 1; y += 1; }
    guard += 1;
  }
  return out;
}

/** The Polymarket event slug for a GPU and month. */
export function forwardSlug(pmToken, year, month) {
  return `${pmToken}-average-rental-price-in-${MONTH_NAMES[month]}-${year}`;
}

/**
 * The Polymarket series every monthly event for a GPU belongs to
 * ("h100-average-rental-price"). One Gamma query on it lists every open month
 * at once — however far out Polymarket has listed — instead of guessing slugs.
 */
export function seriesSlug(pmToken) {
  return `${pmToken}-average-rental-price`;
}

/**
 * The {year, month} a monthly event slug names, or null when the slug is not
 * this GPU's monthly pattern. Strict on purpose: a series could one day carry a
 * differently-shaped event, and it must not be read as a month.
 */
export function parseForwardSlug(pmToken, slug) {
  if (typeof slug !== 'string') return null;
  const m = /^([a-z0-9]+)-average-rental-price-in-([a-z]+)-(\d{4})$/.exec(slug.trim().toLowerCase());
  if (!m || m[1] !== String(pmToken).toLowerCase()) return null;
  const month = MONTH_NAMES.indexOf(m[2]);
  if (month < 1) return null;
  return { year: Number(m[3]), month };
}

/**
 * Turn a Gamma `/events?series_slug=…` listing into the `events` input that
 * computeForwardCurve takes — `[{year, month, slug, event}]`, oldest first.
 *   - keeps only this GPU's monthly slugs (parseForwardSlug);
 *   - drops closed events, and months before the current one: a past month that
 *     is still awaiting resolution is settled history, not a forward price;
 *   - one event per month (the one with the most rungs, should Polymarket ever
 *     list two).
 */
export function eventsFromSeries(pmToken, list, now) {
  if (!Array.isArray(list)) return [];
  const cur = currentMonthId(now);
  const byMonth = new Map();
  for (const ev of list) {
    if (!ev || ev.closed === true) continue;
    const ym = parseForwardSlug(pmToken, ev.slug);
    if (!ym) continue;
    const id = monthId(ym.year, ym.month);
    if (id < cur) continue;
    const prev = byMonth.get(id);
    const n = Array.isArray(ev.markets) ? ev.markets.length : 0;
    const pn = prev && Array.isArray(prev.event.markets) ? prev.event.markets.length : -1;
    if (!prev || n > pn) byMonth.set(id, { year: ym.year, month: ym.month, slug: ev.slug, event: ev });
  }
  return [...byMonth.keys()].sort().map(k => byMonth.get(k));
}

/**
 * Drop forward months that have already ended. Used when an older copy is
 * served (the last-good fallback): a month that was "forward" when the copy
 * was made but is now in the past must not still be drawn as a forecast.
 */
export function pruneExpiredMonths(forward, now) {
  if (!Array.isArray(forward)) return [];
  const cur = currentMonthId(now);
  return forward.filter(f => f && typeof f.month === 'string' && f.month >= cur);
}

/** "Dec 2026" — the human label for a {year, month}. */
export function monthLabel(year, month) {
  return `${MONTH_SHORT[month]} ${year}`;
}

/** The last calendar day of a month, "YYYY-MM-DD" (UTC). */
export function monthEndDate(year, month) {
  const d = new Date(Date.UTC(year, month, 0)); // day 0 of next month = last day
  return d.toISOString().slice(0, 10);
}

/** "YYYY-MM" id. */
export function monthId(year, month) {
  return `${year}-${String(month).padStart(2, '0')}`;
}

/**
 * Normalize Ornn's latest-all payload (or a single daily-index row) into
 * `{date, value}` for one gpu_type, or null if absent. index_value is in
 * USD/GPU-hour.
 */
export function spotFromOrnnLatest(ornnLatest, ornnType) {
  if (!ornnLatest || !Array.isArray(ornnLatest.data)) return null;
  const row = ornnLatest.data.find(r => r && r.gpu_type === ornnType);
  if (!row || row.index_value == null) return null;
  const date = (row.date || ornnLatest.date || '').slice(0, 10) || null;
  return { date, value: round(Number(row.index_value), 4) };
}

/**
 * Normalize Ornn's 3-month history payload into `[{date, value}]`, oldest
 * first. Ornn returns `{data:[{timestamp, index_value}]}`.
 */
export function historyFromOrnn(ornnHistory) {
  if (!ornnHistory || !Array.isArray(ornnHistory.data)) return [];
  const pts = [];
  for (const row of ornnHistory.data) {
    if (!row || row.index_value == null || !row.timestamp) continue;
    pts.push({ date: String(row.timestamp).slice(0, 10), value: round(Number(row.index_value), 4) });
  }
  pts.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
  return pts;
}

/**
 * Assemble the full forward-curve payload from already-fetched raw inputs. Pure
 * — all fetching/caching lives in the route. `events` is the enumerated list,
 * each `{year, month, slug, event}` where `event` is the Polymarket event
 * object or null (404 / empty / fetch failed). `now` is a Date (injectable for
 * tests).
 *
 * Returns { gpu, label, asOf, spot, history, forward, warnings } — the route
 * adds `sources` and any cache/staleness flags.
 */
export function computeForwardCurve({ gpu, ornnLatest, ornnHistory, events, now, confidence, ornnEnabled = true }) {
  const map = GPU_MAP[gpu];
  if (!map) throw new Error(`unknown gpu: ${gpu}`);
  const asOf = (now || new Date()).toISOString();
  const warnings = [];

  const spot = spotFromOrnnLatest(ornnLatest, map.ornn);
  const history = historyFromOrnn(ornnHistory);
  // When the Ornn source is gated off (no data-licensing agreement; see the
  // route), its spot/history are intentionally absent — that is not a failure,
  // so it is not warned about. The route marks the payload ornnGated instead.
  if (ornnEnabled) {
    if (!spot) warnings.push('Ornn spot index unavailable for ' + map.ornn);
    if (!history.length) warnings.push('Ornn price history unavailable for ' + map.ornn);
  }

  // Polymarket lists markets for the near consecutive months, then quarter-ends,
  // then year-end — NOT every calendar month out to 2028. A month with no listed
  // event is therefore normal sparsity, silently skipped, not a warning; only a
  // month listed but unplottable, or a fetch that failed, is worth flagging.
  const forward = [];
  let listed = 0;
  for (const ev of events || []) {
    const markets = ev && ev.event && Array.isArray(ev.event.markets) ? ev.event.markets : null;
    if (!markets || !markets.length) continue;
    listed += 1;
    const ladder = buildLadder(markets);
    const s = summarizeLadder(ladder, confidence);
    // A month whose ladder does not even bracket the median is not a plottable
    // point — record that it was seen but carry no invented value.
    forward.push({
      month: monthId(ev.year, ev.month),
      label: monthLabel(ev.year, ev.month),
      date: monthEndDate(ev.year, ev.month),
      median: s.median,
      mean: s.mean,
      p25: s.p25,
      p75: s.p75,
      volume: s.volume,
      nStrikes: s.nStrikes,
      confident: s.confident,
      reason: s.reason,
    });
  }
  // Oldest first, whatever order the listing arrived in — the chart and the
  // "first → last" move both read the array positionally.
  forward.sort((a, b) => (a.month < b.month ? -1 : a.month > b.month ? 1 : 0));
  if (listed && !forward.some(f => f.median != null)) {
    warnings.push('Polymarket months are listed but none resolved to a plottable implied price');
  } else if (!listed) {
    warnings.push('no Polymarket markets listed for ' + map.label);
  }

  return {
    gpu,
    label: map.label,
    asOf,
    spot,
    history,
    forward,
    monthsListed: listed,
    warnings,
  };
}

/* ─────────────────────────────────────────────────────────────────────────
 * Curve-over-time reconstruction.
 *
 * Polymarket stores each market's Yes-price as an hourly time series, so the
 * forward curve AS IT STOOD on a past date can be rebuilt from real odds —
 * nothing is invented. The route fetches each strike's history; these pure
 * helpers turn "every strike's Yes-price at timestamp T" back into the implied
 * median per month, exactly as the live curve is built from today's prices.
 * ───────────────────────────────────────────────────────────────────────── */

/** The Yes clobTokenId of a market (resolved by outcome label), or null. */
export function marketYesToken(market) {
  const toks = safeJsonArray(market && market.clobTokenIds);
  if (!toks || !toks.length) return null;
  const outs = safeJsonArray(market && market.outcomes);
  let yi = 0;
  if (outs && outs.length) {
    const i = outs.findIndex(o => /^\s*yes\s*$/i.test(String(o)));
    if (i >= 0) yi = i;
  }
  const t = toks[yi];
  return t == null ? null : String(t);
}

/**
 * Last-observation-carried-forward price lookup. `points` is a token's history
 * [{timestamp, price}] ascending (seconds). Returns the price of the latest
 * point at or before `tsSec`, or null if `tsSec` predates the market (so a
 * month that did not exist yet contributes nothing, never a guess).
 */
export function priceAtOrBefore(points, tsSec) {
  if (!Array.isArray(points) || !points.length) return null;
  if (tsSec < points[0].timestamp) return null;
  let lo = 0, hi = points.length - 1, ans = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (points[mid].timestamp <= tsSec) { ans = mid; lo = mid + 1; } else { hi = mid - 1; }
  }
  if (ans < 0) return null;
  const p = Number(points[ans].price);
  return isFinite(p) ? Math.min(1, Math.max(0, p)) : null;
}

/** Clean a reconstructed [{K, p}] ladder: sort by strike, dedup, clamp the
 *  survival function monotonically non-increasing — the same shape rule the
 *  live ladder obeys. */
export function cleanKPLadder(rows) {
  const sorted = (rows || [])
    .filter(r => r && isFinite(r.K) && r.p != null && isFinite(r.p))
    .map(r => ({ K: +r.K, p: Math.min(1, Math.max(0, +r.p)) }))
    .sort((a, b) => a.K - b.K);
  const dedup = [];
  for (const r of sorted) {
    const prev = dedup[dedup.length - 1];
    if (prev && prev.K === r.K) continue;
    dedup.push(r);
  }
  for (let i = 1; i < dedup.length; i++) {
    if (dedup[i].p > dedup[i - 1].p) dedup[i].p = dedup[i - 1].p;
  }
  return dedup;
}

/**
 * Rebuild the implied median per month as of `tsSec`. `months` is
 * [{year, month, markets}]; `historyByToken` maps a Yes token id to its
 * ascending [{timestamp, price}] series. A month with no bracketable median at
 * that time comes back median:null (not plotted), never extrapolated.
 */
export function reconstructCurveAt(months, historyByToken, tsSec) {
  const out = [];
  for (const mm of months || []) {
    const rows = [];
    for (const market of mm.markets || []) {
      const K = parseStrike(market);
      const tok = marketYesToken(market);
      if (K == null || !tok) continue;
      const p = priceAtOrBefore(historyByToken[tok], tsSec);
      if (p == null) continue;
      rows.push({ K, p });
    }
    const ladder = cleanKPLadder(rows);
    const median = ladder.length >= 2 ? crossingStrike(ladder, 0.5) : null;
    out.push({
      month: monthId(mm.year, mm.month),
      label: monthLabel(mm.year, mm.month),
      date: monthEndDate(mm.year, mm.month),
      median: median != null ? round(median) : null,
    });
  }
  return out;
}

/* ─────────────────────────────────────────────────────────────────────────
 * GetDeploying "actual" rental price (the free, licence-clear stand-in for the
 * Ornn settlement index). GetDeploying publishes a weekly on-demand median $/hr
 * per GPU under CC BY. It is a DIFFERENT measure from the Ornn index the market
 * settles on, so it is labelled a comparable market price, not the settlement.
 * ───────────────────────────────────────────────────────────────────────── */

/**
 * Normalize a GetDeploying dataset JSON (`{meta, data:[{date, billing_type,
 * provider_median_price, ...}]}`) into on-demand `[{date, value}]`, oldest
 * first, kept to the most recent `maxPoints`.
 */
export function actualFromGetDeploying(json, maxPoints = 180) {
  if (!json || !Array.isArray(json.data)) return [];
  const pts = [];
  for (const r of json.data) {
    if (!r || r.billing_type !== 'ON_DEMAND') continue;
    const v = Number(r.provider_median_price);
    if (!(v > 0) || typeof r.date !== 'string') continue;
    pts.push({ date: r.date.slice(0, 10), value: round(v, 4) });
  }
  pts.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
  // Collapse duplicate dates (keep last) and cap length.
  const byDate = new Map();
  for (const p of pts) byDate.set(p.date, p);
  const uniq = [...byDate.values()];
  return uniq.slice(Math.max(0, uniq.length - maxPoints));
}
