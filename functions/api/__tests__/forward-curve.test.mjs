/**
 * The Polymarket-implied forward curve maths. These pin down the parts that are
 * easy to get subtly wrong and serve a plausible-but-false price:
 *   - the strike comes from the title, never from groupItemThreshold (a row index);
 *   - Yes-prob is read by outcome label, not blind index 0;
 *   - the survival function is clamped non-increasing before any crossing;
 *   - the median is interpolated at p=0.5 and the band at p=0.75 / p=0.25;
 *   - a far-dated ladder whose top rung still carries mass is flagged
 *     low-confidence and the MEAN (not the median) is the thing that goes wrong;
 *   - a month that does not bracket the median yields null, never a guess.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  parseStrike,
  parseYesProb,
  marketVolume,
  buildLadder,
  crossingStrike,
  trapezoidalMean,
  summarizeLadder,
  enumerateMonths,
  forwardSlug,
  monthEndDate,
  monthId,
  monthLabel,
  spotFromOrnnLatest,
  historyFromOrnn,
  computeForwardCurve,
  seriesSlug,
  parseForwardSlug,
  eventsFromSeries,
  pruneExpiredMonths,
  fallbackHorizon,
  currentMonthId,
  marketYesToken,
  priceAtOrBefore,
  cleanKPLadder,
  reconstructCurveAt,
  actualFromGetDeploying,
} from '../_forward-curve.js';

/** A rung in Polymarket's wire shape: strike in the title, prices JSON-encoded. */
function rung(strike, yesProb, { volume = 1000, outcomesReversed = false } = {}) {
  const yes = String(yesProb);
  const no = String(+(1 - yesProb).toFixed(6));
  return {
    groupItemTitle: 'Above $' + strike.toFixed(2),
    groupItemThreshold: '7', // deliberately bogus: must be ignored
    question: 'H100 average rental price above $' + strike.toFixed(2) + ' in December 2026?',
    outcomes: outcomesReversed ? '["No", "Yes"]' : '["Yes", "No"]',
    outcomePrices: outcomesReversed ? `["${no}", "${yes}"]` : `["${yes}", "${no}"]`,
    volumeNum: volume,
    closed: false,
  };
}

/* ── strike parsing ─────────────────────────────────────────────────────── */

test('parseStrike reads the dollar strike from the title, not groupItemThreshold', () => {
  assert.equal(parseStrike({ groupItemTitle: 'Above $9.40', groupItemThreshold: '3' }), 9.40);
  assert.equal(parseStrike({ groupItemTitle: 'Above $36', groupItemThreshold: '0' }), 36);
  assert.equal(parseStrike({ groupItemTitle: 'Above $1,250.50' }), 1250.5);
  assert.equal(parseStrike({ groupItemTitle: 'Above $0.25' }), 0.25);
});

test('parseStrike prefers the $-number over a stray year in the question', () => {
  // No groupItemTitle: must still find $2.10, not 2026.
  assert.equal(parseStrike({ question: 'Above $2.10 in December 2026?' }), 2.10);
});

test('parseStrike returns null when there is no number', () => {
  assert.equal(parseStrike({ groupItemTitle: 'Yes' }), null);
  assert.equal(parseStrike({}), null);
});

/* ── Yes probability ────────────────────────────────────────────────────── */

test('parseYesProb decodes the JSON-string prices and clamps to [0,1]', () => {
  assert.equal(parseYesProb({ outcomes: '["Yes", "No"]', outcomePrices: '["0.505", "0.495"]' }), 0.505);
  assert.equal(parseYesProb({ outcomes: '["Yes", "No"]', outcomePrices: '["1.4", "0"]' }), 1);
});

test('parseYesProb resolves Yes by label even when the pair is reversed', () => {
  // Yes is index 1 here; a blind index-0 read would return the No price.
  assert.equal(parseYesProb({ outcomes: '["No", "Yes"]', outcomePrices: '["0.3", "0.7"]' }), 0.7);
});

test('marketVolume prefers volumeNum then volume, else 0', () => {
  assert.equal(marketVolume({ volumeNum: 12.5 }), 12.5);
  assert.equal(marketVolume({ volume: '30' }), 30);
  assert.equal(marketVolume({}), 0);
});

/* ── ladder cleaning ────────────────────────────────────────────────────── */

test('buildLadder sorts ascending by strike', () => {
  const l = buildLadder([rung(3.2, 0.4), rung(2.8, 0.8), rung(3.0, 0.6)]);
  assert.deepEqual(l.map(r => r.K), [2.8, 3.0, 3.2]);
});

test('buildLadder clamps a crossed rung down to monotone non-increasing', () => {
  // The $3.0 rung prints 0.9 (above its $2.8 neighbour's 0.8) — book noise.
  const l = buildLadder([rung(2.8, 0.8), rung(3.0, 0.9), rung(3.2, 0.4)]);
  assert.deepEqual(l.map(r => r.p), [0.8, 0.8, 0.4]);
});

test('buildLadder collapses duplicate strikes, keeping the higher-volume rung', () => {
  const l = buildLadder([rung(3.0, 0.6, { volume: 10 }), rung(3.0, 0.65, { volume: 999 })]);
  assert.equal(l.length, 1);
  assert.equal(l[0].p, 0.65);
  assert.equal(l[0].volume, 999);
});

/* ── crossings & mean ───────────────────────────────────────────────────── */

test('crossingStrike interpolates the median at p=0.5', () => {
  // p falls 0.505 → 0.385 as K rises 3.10 → 3.20; p=0.5 sits just inside.
  const l = [{ K: 3.10, p: 0.505 }, { K: 3.20, p: 0.385 }];
  const med = crossingStrike(l, 0.5);
  assert.ok(Math.abs(med - 3.1042) < 1e-3, 'median ≈ 3.104, got ' + med);
});

test('crossingStrike returns null when the target is not bracketed', () => {
  const l = [{ K: 2.0, p: 0.9 }, { K: 2.5, p: 0.7 }]; // never reaches 0.25
  assert.equal(crossingStrike(l, 0.25), null);
});

test('trapezoidalMean = K_min + Σ (ΔK)·p_i', () => {
  const l = [{ K: 2.0, p: 1 }, { K: 3.0, p: 0.5 }, { K: 4.0, p: 0 }];
  // 2 + (3-2)*1 + (4-3)*0.5 = 3.5
  assert.equal(trapezoidalMean(l), 3.5);
});

/* ── summarizeLadder: near vs far ───────────────────────────────────────── */

test('a near-month ladder is confident; median and mean agree', () => {
  // Mirrors the real H100 Dec-2026 ladder (tight, well-bracketed).
  const markets = [
    rung(3.50, 0.095), rung(3.40, 0.155), rung(3.30, 0.285), rung(3.20, 0.385),
    rung(3.10, 0.505), rung(3.00, 0.635), rung(2.90, 0.695), rung(2.80, 0.845),
    rung(2.70, 0.885), rung(2.60, 0.925), rung(2.50, 0.955), rung(2.40, 0.9665),
  ];
  const s = summarizeLadder(buildLadder(markets));
  assert.ok(s.confident, 'should be confident: ' + s.reason);
  assert.ok(Math.abs(s.median - 3.10) < 0.02, 'median ≈ 3.10, got ' + s.median);
  assert.ok(Math.abs(s.mean - s.median) < 0.1, 'mean and median agree near-term');
  assert.ok(s.p25 < s.median && s.median < s.p75, 'band straddles the median');
  assert.ok(s.p25 > 2.8 && s.p25 < 2.95, 'p25 ≈ 2.86, got ' + s.p25);
  assert.ok(s.p75 > 3.25 && s.p75 < 3.40, 'p75 ≈ 3.33, got ' + s.p75);
});

test('a far-month ladder with mass above the top rung is flagged low-confidence; mean diverges from median', () => {
  // Mirrors the real H100 Dec-2028 ladder: wide strikes, top rung still ~0.125.
  const markets = [
    rung(0.25, 0.885), rung(0.50, 0.82), rung(1.0, 0.72), rung(1.5, 0.63),
    rung(2.0, 0.49), rung(2.5, 0.40), rung(3.0, 0.33), rung(4.0, 0.27),
    rung(5.0, 0.23), rung(6.0, 0.20), rung(8.0, 0.17), rung(10.0, 0.15),
    rung(13.0, 0.125),
  ];
  const s = summarizeLadder(buildLadder(markets));
  assert.equal(s.confident, false, 'top rung still carries mass → not confident');
  assert.match(s.reason, /mass above top strike|mass below bottom strike/);
  assert.ok(s.median != null && s.median > 1.5 && s.median < 2.5, 'median robust ≈ low-$2s, got ' + s.median);
  assert.ok(s.mean > s.median + 0.8, 'mean inflated by the ignored upper tail: ' + s.mean + ' vs ' + s.median);
});

test('too few rungs → not confident, nulls, no guess', () => {
  const s = summarizeLadder(buildLadder([rung(3.0, 0.6)]));
  assert.equal(s.confident, false);
  assert.equal(s.median, null);
  assert.equal(s.reason, 'too few strikes');
});

test('a ladder that never reaches p=0.5 yields a null median, never an extrapolation', () => {
  // Whole ladder sits above 0.5 → the true median is above the top strike.
  const markets = [rung(1.0, 0.95), rung(1.5, 0.80), rung(2.0, 0.70), rung(2.5, 0.60)];
  const s = summarizeLadder(buildLadder(markets));
  assert.equal(s.median, null);
  assert.equal(s.confident, false);
  assert.match(s.reason, /median not bracketed/);
});

/* ── month enumeration & slugs ──────────────────────────────────────────── */

test('enumerateMonths spans inclusive across a year boundary', () => {
  const ms = enumerateMonths(2026, 11, 2028, 12);
  assert.deepEqual(ms[0], { year: 2026, month: 11 });
  assert.deepEqual(ms[ms.length - 1], { year: 2028, month: 12 });
  assert.equal(ms.length, 26); // Nov 2026 .. Dec 2028
});

test('forwardSlug / monthEndDate / monthId / monthLabel match the real patterns', () => {
  assert.equal(forwardSlug('h100', 2027, 1), 'h100-average-rental-price-in-january-2027');
  assert.equal(forwardSlug('b200', 2026, 12), 'b200-average-rental-price-in-december-2026');
  assert.equal(monthEndDate(2026, 12), '2026-12-31');
  assert.equal(monthEndDate(2028, 2), '2028-02-29'); // leap year
  assert.equal(monthId(2027, 3), '2027-03');
  assert.equal(monthLabel(2028, 12), 'Dec 2028');
});

/* ── series discovery (no fixed end date) ───────────────────────────────── */

test('seriesSlug / parseForwardSlug read the real Polymarket patterns, strictly', () => {
  assert.equal(seriesSlug('h100'), 'h100-average-rental-price');
  assert.deepEqual(parseForwardSlug('h100', 'h100-average-rental-price-in-december-2028'), { year: 2028, month: 12 });
  assert.deepEqual(parseForwardSlug('b300', 'b300-average-rental-price-in-march-2031'), { year: 2031, month: 3 });
  assert.equal(parseForwardSlug('h100', 'h200-average-rental-price-in-december-2028'), null, 'another GPU');
  assert.equal(parseForwardSlug('h100', 'h100-average-rental-price-in-q4-2028'), null, 'not a month');
  assert.equal(parseForwardSlug('h100', 'h100-average-rental-price-in-december-2028-extra'), null);
  assert.equal(parseForwardSlug('h100', null), null);
});

test('eventsFromSeries keeps current+future months of this GPU, oldest first, one per month', () => {
  const now = new Date('2027-03-15T00:00:00Z');
  const ev = (slug, extra = {}) => ({ slug, closed: false, markets: [{}, {}], ...extra });
  const out = eventsFromSeries('h100', [
    ev('h100-average-rental-price-in-december-2030'),            // far: kept (no fixed end)
    ev('h100-average-rental-price-in-march-2027'),               // current: kept
    ev('h100-average-rental-price-in-february-2027'),            // ended: dropped
    ev('h100-average-rental-price-in-june-2027', { closed: true }), // closed: dropped
    ev('h200-average-rental-price-in-june-2027'),                // other GPU: dropped
    ev('h100-average-rental-price-in-september-2027'),
    ev('h100-average-rental-price-in-september-2027', { markets: [{}, {}, {}] }), // dup: more rungs wins
    null,
  ], now);
  assert.deepEqual(out.map(e => monthId(e.year, e.month)), ['2027-03', '2027-09', '2030-12']);
  assert.equal(out[1].event.markets.length, 3);
  assert.deepEqual(eventsFromSeries('h100', null, now), []);
});

test('pruneExpiredMonths drops months that have ended since a copy was made', () => {
  const fwd = [{ month: '2026-12' }, { month: '2027-01' }, { month: '2028-12' }];
  assert.deepEqual(pruneExpiredMonths(fwd, new Date('2027-01-02T00:00:00Z')).map(f => f.month), ['2027-01', '2028-12']);
  assert.deepEqual(pruneExpiredMonths(null, new Date()), []);
});

test('the fallback horizon rolls with the clock instead of stopping at 2028', () => {
  assert.deepEqual(fallbackHorizon(new Date('2026-12-03T00:00:00Z')), { year: 2028, month: 12 });
  assert.deepEqual(fallbackHorizon(new Date('2029-06-01T00:00:00Z')), { year: 2031, month: 12 });
  assert.equal(currentMonthId(new Date('2029-06-30T23:59:59Z')), '2029-06');
  // Worst case is January: 36 slugs, inside the Workers subrequest budget.
  const end = fallbackHorizon(new Date('2027-01-01T00:00:00Z'));
  assert.equal(enumerateMonths(2027, 1, end.year, end.month).length, 36);
});

test('computeForwardCurve returns months oldest-first whatever order they arrive in', () => {
  const near = [rung(3.50, 0.095), rung(3.10, 0.505), rung(2.70, 0.885), rung(2.50, 0.955)];
  const out = computeForwardCurve({
    gpu: 'H100', ornnEnabled: false, now: new Date('2026-12-01T00:00:00Z'),
    events: [
      { year: 2028, month: 12, event: { markets: near } },
      { year: 2026, month: 12, event: { markets: near } },
    ],
  });
  assert.deepEqual(out.forward.map(f => f.month), ['2026-12', '2028-12']);
});

/* ── Ornn normalization ─────────────────────────────────────────────────── */

test('spotFromOrnnLatest picks the right gpu_type and date', () => {
  const latest = {
    success: true, date: '2026-11-28T05:00:00.000Z',
    data: [
      { gpu_type: 'H100 SXM', region: 'global', index_value: 3.13, date: '2026-11-28T05:00:00.000Z' },
      { gpu_type: 'H200', region: 'global', index_value: 7.13, date: '2026-11-28T05:00:00.000Z' },
    ],
  };
  assert.deepEqual(spotFromOrnnLatest(latest, 'H100 SXM'), { date: '2026-11-28', value: 3.13 });
  assert.equal(spotFromOrnnLatest(latest, 'B300'), null);
});

test('historyFromOrnn normalizes and sorts oldest-first', () => {
  const h = historyFromOrnn({
    data: [
      { timestamp: '2026-09-02T04:00:00.000Z', index_value: 2.92 },
      { timestamp: '2026-09-01T04:00:00.000Z', index_value: 2.82 },
    ],
  });
  assert.deepEqual(h, [{ date: '2026-09-01', value: 2.82 }, { date: '2026-09-02', value: 2.92 }]);
});

/* ── full assembly ──────────────────────────────────────────────────────── */

test('computeForwardCurve assembles spot + history + forward and records skips', () => {
  const near = [
    rung(3.50, 0.095), rung(3.30, 0.285), rung(3.10, 0.505), rung(2.90, 0.695),
    rung(2.70, 0.885), rung(2.50, 0.955),
  ];
  const out = computeForwardCurve({
    gpu: 'H100',
    ornnLatest: { date: '2026-11-28', data: [{ gpu_type: 'H100 SXM', index_value: 3.13, date: '2026-11-28' }] },
    ornnHistory: { data: [{ timestamp: '2026-09-01', index_value: 2.82 }] },
    events: [
      { year: 2026, month: 12, slug: 'h100-average-rental-price-in-december-2026', event: { markets: near } },
      { year: 2027, month: 1, slug: 'h100-average-rental-price-in-january-2027', event: null }, // 404
    ],
    now: new Date('2026-11-30T00:00:00Z'),
  });
  assert.equal(out.gpu, 'H100');
  assert.equal(out.label, 'Nvidia H100');
  assert.deepEqual(out.spot, { date: '2026-11-28', value: 3.13 });
  assert.equal(out.history.length, 1);
  assert.equal(out.forward.length, 1, 'the 404 month is skipped, not invented');
  assert.equal(out.monthsListed, 1, 'only the listed month counts; the 404 is normal sparsity, not a warning');
  assert.equal(out.forward[0].month, '2026-12');
  assert.equal(out.forward[0].date, '2026-12-31');
  assert.ok(out.forward[0].median > 3.0 && out.forward[0].median < 3.2);
  assert.ok(!out.warnings.some(w => /skipped/.test(w)), 'sparse/missing months must not be warnings');
});

test('computeForwardCurve warns, never throws, when both sources are empty', () => {
  const out = computeForwardCurve({
    gpu: 'B300', ornnLatest: null, ornnHistory: null, events: [], now: new Date('2026-11-30T00:00:00Z'),
  });
  assert.equal(out.spot, null);
  assert.deepEqual(out.history, []);
  assert.deepEqual(out.forward, []);
  assert.ok(out.warnings.length >= 2);
});

/* ── curve-over-time reconstruction ─────────────────────────────────────── */

function tokRung(strike, yesProb, yesToken) {
  const r = rung(strike, yesProb);
  r.clobTokenIds = JSON.stringify([yesToken, 'no-' + yesToken]);
  return r;
}

test('marketYesToken resolves the Yes token by outcome label, even reversed', () => {
  assert.equal(marketYesToken({ outcomes: '["Yes","No"]', clobTokenIds: '["YES1","NO1"]' }), 'YES1');
  assert.equal(marketYesToken({ outcomes: '["No","Yes"]', clobTokenIds: '["NO1","YES1"]' }), 'YES1');
  assert.equal(marketYesToken({ clobTokenIds: '[]' }), null);
});

test('priceAtOrBefore steps backward and returns null before the first point', () => {
  const pts = [{ timestamp: 100, price: 0.9 }, { timestamp: 200, price: 0.6 }, { timestamp: 300, price: 0.4 }];
  assert.equal(priceAtOrBefore(pts, 50), null, 'before market existed → null, never a guess');
  assert.equal(priceAtOrBefore(pts, 100), 0.9);
  assert.equal(priceAtOrBefore(pts, 250), 0.6, 'carry last observation forward');
  assert.equal(priceAtOrBefore(pts, 9999), 0.4);
  assert.equal(priceAtOrBefore([], 100), null);
});

test('cleanKPLadder sorts, dedups and clamps the survival function monotonic', () => {
  const l = cleanKPLadder([{ K: 3.2, p: 0.4 }, { K: 2.8, p: 0.8 }, { K: 3.0, p: 0.9 }, { K: 2.8, p: 0.1 }]);
  assert.deepEqual(l.map(r => r.K), [2.8, 3.0, 3.2]);
  assert.deepEqual(l.map(r => r.p), [0.8, 0.8, 0.4], '3.0 clamped down to its 2.8 neighbour');
});

test('reconstructCurveAt rebuilds the implied median at a past timestamp', () => {
  const months = [{
    year: 2027, month: 3, markets: [
      tokRung(2.80, 0.9, 'A'), tokRung(3.00, 0.6, 'B'), tokRung(3.20, 0.4, 'C'), tokRung(3.40, 0.2, 'D'),
    ],
  }];
  const historyByToken = {
    A: [{ timestamp: 100, price: 0.95 }, { timestamp: 200, price: 0.90 }],
    B: [{ timestamp: 100, price: 0.70 }, { timestamp: 200, price: 0.60 }],
    C: [{ timestamp: 100, price: 0.55 }, { timestamp: 200, price: 0.40 }],
    D: [{ timestamp: 100, price: 0.30 }, { timestamp: 200, price: 0.20 }],
  };
  const out = reconstructCurveAt(months, historyByToken, 150);
  assert.equal(out.length, 1);
  assert.equal(out[0].month, '2027-03');
  assert.ok(out[0].median > 3.2 && out[0].median < 3.4, 'median ≈ 3.23, got ' + out[0].median);
});

test('reconstructCurveAt yields null median before the market existed — no extrapolation', () => {
  const months = [{ year: 2027, month: 3, markets: [tokRung(3.0, 0.6, 'B'), tokRung(3.2, 0.4, 'C')] }];
  const historyByToken = { B: [{ timestamp: 1000, price: 0.6 }], C: [{ timestamp: 1000, price: 0.4 }] };
  const out = reconstructCurveAt(months, historyByToken, 500);
  assert.equal(out[0].median, null);
});

/* ── GetDeploying "actual" line ─────────────────────────────────────────── */

test('actualFromGetDeploying keeps on-demand points, oldest-first, dedups dates', () => {
  const json = { meta: { last_snapshot: '2026-12-09' }, data: [
    { date: '2026-12-01', billing_type: 'ON_DEMAND', provider_median_price: 3.5 },
    { date: '2026-12-01', billing_type: 'SPOT', provider_median_price: 1.1 },        // skipped: not on-demand
    { date: '2026-12-08', billing_type: 'ON_DEMAND', provider_median_price: 3.73 },
    { date: '2026-11-24', billing_type: 'ON_DEMAND', provider_median_price: 3.4 },
    { date: '2026-12-08', billing_type: 'ON_DEMAND', provider_median_price: 3.8 },   // dup date → last kept
  ]};
  const pts = actualFromGetDeploying(json);
  assert.deepEqual(pts.map(p => p.date), ['2026-11-24', '2026-12-01', '2026-12-08']);
  assert.equal(pts[pts.length - 1].value, 3.8, 'duplicate date keeps the last value');
  assert.equal(pts[0].value, 3.4);
});

test('actualFromGetDeploying returns [] on junk', () => {
  assert.deepEqual(actualFromGetDeploying(null), []);
  assert.deepEqual(actualFromGetDeploying({ data: 'nope' }), []);
  assert.deepEqual(actualFromGetDeploying({ data: [{ date: 'x', billing_type: 'ON_DEMAND', provider_median_price: 0 }] }), []);
});
