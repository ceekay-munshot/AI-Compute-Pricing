/**
 * Cloudflare Pages Function — Compute Forward Curve
 * Route: /api/gpu-forward-curve?gpu=H100|H200|B200|B300
 * Method: GET
 *
 * Reproduces Polymarket's implied forward curve for Nvidia GPU rental prices:
 * the real Ornn OCPI spot index today, sweeping into the market-implied forward
 * path out to Dec 2028, per GPU, with a middle-50% likely-range band.
 *
 * TWO UPSTREAM SOURCES, BOTH FETCHED SERVER-SIDE
 *   A) Ornn OCPI (https://data.ornn.com) — the real settled spot index and its
 *      free-tier 3-month daily history. index_value is USD/GPU-hour (stated in
 *      Ornn's prose, not the JSON). The Polymarket markets settle on THIS index,
 *      so spot and forward share one underlying series.
 *   B) Polymarket Gamma (https://gamma-api.polymarket.com) — one event per GPU
 *      per month, each a ladder of binary "Above $X" markets. ONE request per
 *      GPU lists every open month of the GPU's series
 *      (/events?series_slug=h100-average-rental-price&closed=false), so the
 *      curve covers whatever months Polymarket lists — Dec 2028 today, later
 *      months as they are added — with no end date coded here. Only if that
 *      listing cannot be read do we fall back to guessing one slug per month
 *      (current month → December two years out). Each month's ladder becomes a
 *      Polymarket-implied Rental Price (PIRP). See _forward-curve.js for the
 *      maths and why the median is the plotted value.
 *
 * Response:
 *   { gpu, label, asOf,
 *     spot:    { date, value, source:"Ornn OCPI" } | null,
 *     history: [ { date, value } ],                 // Ornn 3mo actuals, oldest-first
 *     forward: [ { month, label, date, median, mean, p25, p75,
 *                  volume, nStrikes, confident, reason } ],
 *     sources: ["Ornn Data — OCPI", "Polymarket"],
 *     warnings: [ ... ],
 *     checkedAt: ISO,      // when this response last tried the upstreams
 *     stale:   true | undefined,  // an older last-good copy; asOf says how old
 *     partial: true | undefined } // fresh, but some months could not be read
 *
 * ORNN DATA IS GATED OFF BY DEFAULT — LICENSING
 * Ornn's Terms of Use (data.ornn.com/terms) grant only internal/personal use
 * and forbid publishing, redistributing, caching or otherwise commercialising
 * their index values in raw OR DERIVED form without a separate signed written
 * agreement; they state outright that attribution does NOT constitute consent.
 * This dashboard is public, so by default we do NOT fetch, cache or display any
 * Ornn Company Data: the spot line, its 3-month history and the spot KPI are
 * omitted, the payload is marked `ornnGated:true`, and only the Polymarket-
 * implied forward (derived from Polymarket's own public odds, not Ornn's data)
 * is served. Set the environment variable ORNN_LICENSE_OK (to 1/true/yes/on)
 * ONLY once such a written agreement with Ornn is in place; that turns the Ornn
 * spot + history back on. Polymarket reads are public and always enabled.
 *
 * CACHING — EDGE ONLY, NEVER KV
 * google-dash is the sole writer of HISTORY_KV; this repo must never write it.
 * Responses are cached at the edge (~1h) via withEdgeCache, and a healthy
 * payload is also stashed under a schema-versioned last-good key (7 days). On
 * any upstream failure the handler serves that last-good copy with stale:true,
 * its ORIGINAL asOf (so the reader sees how old it is) and any months that have
 * since ended dropped; it is marked no-store so the next request retries. With
 * no last-good copy, whatever did load is served with partial:true — never
 * labelled as a last-good copy it is not. Nothing is fabricated: a month with no
 * bracketable median comes back with median:null and is not plotted.
 */

import { withEdgeCache, schemaCacheKey } from './_edge-cache.js';
import {
  GPU_MAP,
  FORWARD_GPUS,
  enumerateMonths,
  fallbackHorizon,
  forwardSlug,
  seriesSlug,
  eventsFromSeries,
  pruneExpiredMonths,
  computeForwardCurve,
} from './_forward-curve.js';

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type',
};

const ORNN_BASE = 'https://data.ornn.com/api/public-index';
const GAMMA_BASE = 'https://gamma-api.polymarket.com';

// Generic client name — never the user's identity. Some APIs want a UA; this
// keeps the dashboard anonymous.
const FETCH_HEADERS = { 'Accept': 'application/json', 'User-Agent': 'ai-compute-pricing-dashboard' };

const EDGE_TTL = 3600;     // edge lifetime, seconds (~1h) — bounds the fan-out
const BROWSER_TTL = 300;   // reader max-age, seconds
// The last-good copy is kept a week. A forward curve a few days old, shown
// with its date, is far more useful than a blank chart while Polymarket is
// unreachable; months that end in the meantime are pruned before it is served.
const LAST_GOOD_TTL = 7 * 86400;
const FETCH_TIMEOUT_MS = 10000;
const CONCURRENCY = 8;
// Gamma pages /events at 50 (above 50 it insists on gzip). A series holds one
// event per listed month — ~8 today — so one page is the norm; the cap only
// stops a runaway loop.
const SERIES_PAGE = 50;
const SERIES_MAX_PAGES = 4;
const RETRY_DELAY_MS = 400;

function jsonResp(data, status = 200, cache = `public, max-age=${BROWSER_TTL}, s-maxage=${EDGE_TTL}`) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json', 'Cache-Control': cache, ...CORS },
  });
}

export function onRequestOptions() {
  return new Response(null, { status: 204, headers: CORS });
}

function normalizeGpu(raw) {
  if (!raw) return 'H100';
  const up = String(raw).toUpperCase().replace(/[^A-Z0-9]/g, '');
  return FORWARD_GPUS.includes(up) ? up : null;
}

async function fetchJson(url, timeoutMs = FETCH_TIMEOUT_MS) {
  // AbortSignal.timeout is available in the Workers runtime; a slow upstream
  // must not hang the whole fan-out.
  const res = await fetch(url, { headers: FETCH_HEADERS, signal: AbortSignal.timeout(timeoutMs) });
  if (res.status === 404) return { status: 404, json: null };
  if (!res.ok) throw new Error(`${url} → HTTP ${res.status}`);
  const json = await res.json();
  return { status: res.status, json };
}

/**
 * fetchJson with retries on a thrown error (network, timeout, 5xx/429). A 404
 * is an answer, not a failure, so it is never retried. One blip on a single
 * request used to mark the whole curve degraded; a retry absorbs it.
 */
async function fetchJsonRetry(url, attempts = 2) {
  let lastErr;
  for (let i = 0; i < attempts; i++) {
    try {
      return await fetchJson(url);
    } catch (e) {
      lastErr = e;
      if (i < attempts - 1) await new Promise(r => setTimeout(r, RETRY_DELAY_MS * (i + 1)));
    }
  }
  throw lastErr;
}

/**
 * Every open event in the GPU's Polymarket series, across pages. Throws when the
 * listing cannot be read, so the caller can fall back to per-slug probing.
 */
async function fetchSeriesEvents(pmToken) {
  const all = [];
  for (let page = 0; page < SERIES_MAX_PAGES; page++) {
    const url = `${GAMMA_BASE}/events?series_slug=${encodeURIComponent(seriesSlug(pmToken))}` +
      `&closed=false&limit=${SERIES_PAGE}&offset=${page * SERIES_PAGE}`;
    const { status, json } = await fetchJsonRetry(url);
    if (status === 404) break;
    const rows = Array.isArray(json) ? json : (json && Array.isArray(json.data) ? json.data : null);
    if (!rows) throw new Error('unexpected Gamma series payload');
    all.push(...rows);
    if (rows.length < SERIES_PAGE) break;
  }
  return all;
}

/** Fetch one Polymarket event by slug, tolerating 404 / empty-array / failure. */
async function fetchEvent(year, month, pmToken) {
  const slug = forwardSlug(pmToken, year, month);
  const url = `${GAMMA_BASE}/events/slug/${slug}`;
  try {
    const { status, json } = await fetchJson(url);
    if (status === 404) return { year, month, slug, event: null, failed: false };
    // /events/slug/<slug> returns the event object; a few deployments answer
    // with an array — take the first entry. [] means "no such event".
    const event = Array.isArray(json) ? (json[0] || null) : (json || null);
    return { year, month, slug, event, failed: false };
  } catch {
    // A failed fetch is distinct from a 404: the month may well have a market,
    // we just could not read it. Record it so the handler can decide whether
    // the whole forward is degraded.
    return { year, month, slug, event: null, failed: true };
  }
}

/** Resolve an array of thunks with bounded concurrency. */
async function mapLimit(items, limit, fn) {
  const out = new Array(items.length);
  let i = 0;
  async function worker() {
    while (i < items.length) {
      const idx = i++;
      out[idx] = await fn(items[idx], idx);
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

function ornnEnabledFrom(env) {
  // Default OFF. Only an explicit affirmative flag turns Ornn on, and only once
  // a signed data-licensing agreement is in place (see this file's header).
  const v = env && env.ORNN_LICENSE_OK;
  if (v == null) return false;
  return ['1', 'true', 'yes', 'on'].includes(String(v).trim().toLowerCase());
}

/**
 * The months to plot, as computeForwardCurve's `events` input, plus how many
 * could not be read. Series listing first (one request, no horizon); per-slug
 * probing only when the listing fails or comes back empty.
 */
async function loadEvents(pmToken, now) {
  try {
    const listed = eventsFromSeries(pmToken, await fetchSeriesEvents(pmToken), now);
    if (listed.length) return { events: listed, failedMonths: 0, discovery: 'series' };
  } catch {
    // fall through to the per-slug probe
  }
  const end = fallbackHorizon(now);
  const months = enumerateMonths(now.getUTCFullYear(), now.getUTCMonth() + 1, end.year, end.month);
  // Single attempt per slug: up to 36 slugs, and Workers caps subrequests per
  // invocation, so a retry here could cost more than it saves.
  const events = await mapLimit(months, CONCURRENCY, m => fetchEvent(m.year, m.month, pmToken));
  return { events, failedMonths: events.filter(e => e.failed).length, discovery: 'slug' };
}

async function buildPayload(context, gpu) {
  const map = GPU_MAP[gpu];
  const now = new Date();

  const ornnEnabled = ornnEnabledFrom(context.env);

  // Polymarket ladders always; Ornn ONLY when licensed — we must not even fetch
  // or cache Ornn's API without an agreement (their §3 forbids the collection
  // itself, not only the display).
  const eventsP = loadEvents(map.pm, now);
  const ornnLatestP = ornnEnabled
    ? fetchJson(`${ORNN_BASE}/daily-index/all`).then(r => r.json).catch(() => null)
    : Promise.resolve(null);
  const ornnHistoryP = ornnEnabled
    ? fetchJson(`${ORNN_BASE}/gpu/${encodeURIComponent(map.ornn)}/index-history`).then(r => r.json).catch(() => null)
    : Promise.resolve(null);

  const [ornnLatest, ornnHistory, loaded] = await Promise.all([ornnLatestP, ornnHistoryP, eventsP]);
  const { events, failedMonths, discovery } = loaded;

  const payload = computeForwardCurve({ gpu, ornnLatest, ornnHistory, events, now, ornnEnabled });
  payload.checkedAt = payload.asOf;
  payload.discovery = discovery;
  payload.ornnGated = !ornnEnabled;
  payload.sources = ornnEnabled ? ['Ornn Data — OCPI', 'Polymarket'] : ['Polymarket'];
  if (payload.spot) payload.spot.source = 'Ornn OCPI';
  if (!ornnEnabled) {
    payload.notice = 'Ornn OCPI spot index omitted — pending a data-licensing agreement. The implied forward is derived from Polymarket prediction-market odds.';
  }

  if (failedMonths) {
    payload.warnings.push(`${failedMonths} Polymarket month(s) could not be fetched`);
  }

  // "Healthy" = at least one plottable implied price, and — only when Ornn is
  // licensed on — a real spot too. A gated payload with a good forward is
  // healthy; its missing spot is deliberate, not a failure.
  const hasForward = payload.forward.some(f => f.median != null);
  const healthy = hasForward && failedMonths === 0 && (!ornnEnabled || !!payload.spot);

  const lastGoodKey = schemaCacheKey(context.request.url, `/__forward-curve-last-good/${gpu}`);
  const cache = caches.default;

  if (healthy) {
    // Stash a 24h last-good copy for the fail-soft path. Stored under its own
    // Cache-Control so it outlives the 1h response entry.
    const stash = jsonResp(payload, 200, `public, max-age=${LAST_GOOD_TTL}`);
    context.waitUntil(cache.put(lastGoodKey, stash.clone()));
    return jsonResp(payload); // withEdgeCache stores this for EDGE_TTL
  }

  // Degraded: prefer a previously-good copy over a thin fresh one. Never
  // fabricate — the last-good values are real numbers we fetched before.
  const prior = await cache.match(lastGoodKey);
  if (prior) {
    const priorJson = await prior.json();
    // A month that has ended since the copy was made is no longer a forward
    // price; drop it rather than draw the past as a forecast.
    priorJson.forward = pruneExpiredMonths(priorJson.forward, now);
    if (priorJson.forward.some(f => f.median != null)) {
      priorJson.stale = true;
      priorJson.partial = undefined;
      // asOf stays the time the numbers were actually fetched, so the page can
      // say how old they are; checkedAt is this failed attempt.
      priorJson.checkedAt = payload.asOf;
      priorJson.warnings = [
        'served from last-good cache: ' +
          (ornnEnabled && !payload.spot ? 'Ornn spot unavailable; ' : '') +
          (!hasForward ? 'no live Polymarket prices; ' : '') +
          (failedMonths ? failedMonths + ' month(s) unreadable; ' : ''),
        ...(priorJson.warnings || []),
      ];
      // no-store so we do not pin a degraded/stale answer at the edge for an hour.
      return jsonResp(priorJson, 200, 'no-store');
    }
  }

  // No usable last-good copy: return the honest, possibly-thin fresh payload,
  // uncached so the next request retries the upstreams. It is NOT a last-good
  // copy, so it is flagged partial, not stale.
  payload.partial = true;
  return jsonResp(payload, 200, 'no-store');
}

export async function onRequestGet(context) {
  const url = new URL(context.request.url);
  const gpu = normalizeGpu(url.searchParams.get('gpu'));
  if (!gpu) {
    return jsonResp(
      { error: 'unknown gpu', allowed: FORWARD_GPUS },
      400,
      'no-store'
    );
  }
  return withEdgeCache(
    context,
    { params: { gpu }, ttl: EDGE_TTL, browserTtl: BROWSER_TTL },
    () => buildPayload(context, gpu)
  );
}
