# AI Compute Pricing

A standalone Cloudflare Pages dashboard for tracking the price of AI compute:
what a million tokens costs across frontier models, and what a GPU-hour costs
across the hardware those models run on.

It began as a **direct copy** of the pricing sections of
[`ceekay-munshot/google-dash`](https://github.com/ceekay-munshot/google-dash)
(at commit `863c950`), lifted out so price tracking has its own home instead of
sitting behind five other tabs. It reads the same data store, so the two
dashboards show identical numbers. The UI, sorting, tooltips and copy are
unchanged except where [Divergence from google-dash](#divergence-from-google-dash)
says otherwise.

---

## The three tabs

**Model Pricing** — the full model pricing table, the frontier
price-per-1M-tokens reference view, the peer matrix and the market-share
signal, plus the *Quality / Value Scatter* subtab.

**GPU Hardware Pricing** — `$/GPU-hour` month-on-month by GPU model, with three
subtabs: *Financial Correlation*, *Infra Monitoring* and *Compute Forward Curve*
(the Polymarket-implied forward path to the furthest listed month — see
[Divergence from google-dash](#divergence-from-google-dash)).

The GPU table's **$/kW-hr** column is the hourly price divided by the card's rated
board power, read from getdeploying's own structured data rather than hardcoded —
their A100 page publishes 300 W (the PCIe part) where a hand-written table would
very likely have said 400 W (SXM). It is the cost of renting a unit of installed
power capacity, **not** an electricity cost, and it is not an efficiency ranking:
board power is published per card and the card named differs by row, while the
price beside it is a median blended across every provider listing that model. The
column states its own caveat under the table. Both sides denominate one GPU, and
the parser refuses to emit a figure if the source ever stops saying so.

**Pricing History** — *Quarterly Model Pricing by Company*, the average `$/1M
tokens` block with its *Model-day weight* vs *Usage weighted* toggle, its *Avg /
QoQ / YoY* views and input/output split out; below it the reverse-proxied
pricepertoken.com/pricing-history chart. The quarterly block used to sit on
Model Pricing between the share signal and the live embed; the chart is new
here, carried over from google-dash's AI Adoption tab where it has always
lived. Neither was modified in the move.

A *By company / Open vs proprietary* switch beside the block's title recuts the
same matrix into two columns — **proprietary** (API-only) against
**open-weight** (weights published to download, any licence) — plus the
open-weight discount in the Avg view. Models are classed one by one, so Gemma
and gpt-oss count as open while Gemini and GPT count as proprietary; the rules
live in `functions/api/_model-openness.js` and agree with OpenRouter's
Hugging Face links on every current model but five documented there. This view
also reads Qwen, Moonshot (Kimi), Z.ai (GLM) and MiniMax, which have no company
column, and is list prices only (model-day weight): a provider's OpenRouter
total cannot be split into its open and proprietary models, so there is nothing
to certify a usage-weighted figure against.

---

## Freshness — how current the numbers are

Caching and freshness are the same dial. **Cache lifetimes stack**: an edge TTL
sits on top of whatever `cf.cacheTtl` a handler puts on its upstream subrequests,
and a browser `max-age` sits on top of that again, so the worst case a reader can
see is roughly their sum. Every number below is picked against how often its
source actually changes.

| Path | Source cadence | Upstream | Edge | Browser | Worst case behind source |
|---|---|---|---|---|---|
| `provider-pricing-matrix` | daily | 1 h | 1 h | 0 | **~2 h** |
| `model-pricing-peer-matrix` | daily | 1 h | 1 h | 5 min | **~2 h** |
| `gpu-hardware-pricing-data` | live scrape | — | 5 min | 0 | **~5 min** |
| `gpu-hardware-pricing-history` (daily view) | daily KV capture | — | — | 2 min | ~2 min |
| `gpu-hardware-pricing-history` (financial, quarter) | getdeploying weekly dataset, updated daily | 3 h | — | 2 min | **~3 h** |
| `pricing-share-signal` | daily KV capture | — | — | 10 min | ~10 min + its matrix |
| the three embeds | third-party | — | — | 5 min | ~5 min |

That row is edge-cached rather than uncached because building it also reads
board power from each model's own page on the source. The cache is the
precondition for the feature, not a bonus, and the 5-minute lifetime keeps the
prices inside the budget they already had. Board power is kept per model and
copied into every build — a figure for a week, a page that publishes none for a
day, a refused or timed-out read not at all — so a wattage can be a week old
beside a 5-minute price, which is fine for a nameplate rating that changes
approximately never. Those entries fill a few models per cache miss, and the
cache is per Cloudflare location, so how many cards carry a figure depends on
where the reader is and how busy that location is; there is no fixed time by
which all of them do. Each row says whether its card has been read.

When getdeploying refuses the listing — it answers 403 to everything while it is
rate-limiting — that row serves the last listing that parsed (kept for a day)
instead of an empty tab, marked as such, and the GPU tab shows its capture time
and drops the word *Live*. That fallback is **never edge-cached**: stored, it
would keep being served for the full 5 minutes after the source recovered. It is
sent `private, max-age=60`, which the edge cache refuses and a browser honours.
The stored fallback copy is keyed with `CACHE_SCHEMA`, so a schema bump abandons
it along with the response entries. Pinned by
`functions/api/__tests__/gpu-listing-fallback.test.mjs`.

If you change a TTL, change it with this table. The trap is that a longer cache
looks free — the page gets faster and nothing appears to break, because stale
prices render exactly like fresh ones.

An open page does not sit still either. It re-runs every fetch every 10 minutes
while visible, and on return to a tab that sat hidden longer than that. The
refresh happens **without remounting**, so a reader keeps their tab, subtab,
toggles and scroll position; a failed background refresh leaves what is on
screen alone rather than replacing it with an error, and a later one that
succeeds clears an error the first load raised. Left alone is not left silent:
once a refresh fails, the block keeps the figures it has rather than blanking
them. (An amber *Not updated since …* line used to appear here; it went with the
other customer-facing alarms and no longer exists. GPU → Infra Monitoring is the
one place that still changes its wording when the data it shows is not current.) The header's *Last loaded* time is the last time this
page actually received figures, not when a refresh was started — and not how
old the figures themselves are, which the table above bounds. The
reverse-proxied embeds reload only on the return-to-a-hidden-tab path, never
under someone reading them. See AUTO-REFRESH in `js/dashboard.jsx`.

Two things this cannot fix, because the data is written elsewhere:

- google-dash is the sole writer of `HISTORY_KV`. If its capture stalls, this
  dashboard faithfully shows the last thing captured. As of 2026-09-18 the GPU
  daily snapshot had no entry for 09-17, and the OpenRouter *provider* share
  capture had not run since 2026-06-09 — the latter does no visible harm only
  because `provider-pricing-matrix` reads those totals live and merges them over
  the captured history.
- The embeds are third-party pages. Their own freshness is theirs.

---

## Divergence from google-dash

The rule elsewhere in this README — *a fix belongs in google-dash first* — still
holds for anything touching how a number is computed. These are the places this
repo has deliberately moved first, and they are all presentation:

- **The Pricing History tab.** google-dash has no such tab; its quarterly block
  sits on Model Pricing and its pricing-history chart sits on AI Adoption. Both
  components are carried over unmodified, only re-parented. Porting this back
  would mean adding a tab google-dash does not want.
- **The Compute Forward Curve subtab** on GPU Hardware Pricing. google-dash has
  no such view. It reproduces Polymarket's implied forward curve for Nvidia GPU
  rental: the market-implied monthly path for the OCPI settlement price out to
  the furthest month Polymarket lists (Dec 2028 as of late 2026), per GPU
  (H100 / H200 / B200 / B300), with a middle-50% likely-range band. There is no
  fixed end date: `/api/gpu-forward-curve` reads every open month of the GPU's
  Polymarket series in one Gamma request (`/events?series_slug=…&closed=false`,
  retried once), so months Polymarket adds later appear on their own and ended
  months drop off; it falls back to probing one slug per month (current month →
  December two years out) only if that listing fails. Each month's "Above $X"
  odds become a Polymarket-implied Rental Price (median where the ladder
  brackets it; thin far-months flagged low-confidence, never extrapolated). The
  result is edge-cached (~1h) with a 7-day last-good fail-soft copy, served
  with its original date (`stale`) and with ended months pruned; a fresh answer
  missing some months is flagged `partial`, not passed off as last-good —
  never KV, never fabricated. The plotted value
  is the **median**, matching Polymarket's own display; the trapezoidal mean is
  computed too but is unreliable once the top rung still carries mass, so it is
  not the line. The maths live in `functions/api/_forward-curve.js` and are unit-
  tested against the real near/far ladder shapes.
  - **Ornn OCPI data is gated OFF by default.** The settled spot index and its
    3-month history (the solid line + spot KPI) come from Ornn, whose
    [Terms of Use](https://data.ornn.com/terms) permit only internal/personal
    use and forbid publishing, redistributing or caching their index values in
    raw *or derived* form without a separate signed written agreement — and state
    that **attribution does not constitute consent**. Because this dashboard is
    public, the route does **not fetch, cache or display any Ornn data** unless
    the environment variable **`ORNN_LICENSE_OK`** is set (to `1`/`true`/`yes`/
    `on`), which should happen only once such an agreement is in place. By
    default the subtab shows the Polymarket-implied forward alone (Polymarket
    reads are public, and the implied prices are derived from Polymarket's own
    odds, not Ornn's data) with the spot slot marked *licensing pending*.
- **The Price Resilience badge** on GPU → Financial Correlation reads
  *Stable/up* · *Mixed* · *Falling* where google-dash reads only *Stable/up* or
  *Falling*, and its period unit follows the month/quarter axis instead of
  always saying `2Q`. google-dash labelled a rising period "Falling" whenever
  the period before it dipped. The Excel export writes the same badge from the
  same rule (`js/gpu-resilience.js`); it used to keep the old binary, so a
  period could read *Mixed* on screen and *Falling* in the download.
- **The header's timestamp** is the last time figures actually arrived, instead
  of a build-time literal that had gone five months stale. (For a while it was
  the time a refresh started, which vouched for freshness even when every fetch
  after it failed.)
- **Figures that are not current say so — on the GPU listing.** GPU → Infra
  Monitoring stops saying *Live* and shows the listing's capture time whenever
  the prices on screen come from an earlier capture. The amber *Not updated
  since …* line that used to do this for every block was removed with the other
  customer-facing alarms. google-dash fetches once and never
  refreshes, so it has no failed refresh to report.
- **GPU → Infra Monitoring no longer carries a *Source updated* clause.** It
  read the listing's own "Updated …" caption with a pattern written for the
  page as it read in April 2026, matched nothing on the page served now, and
  so never rendered. It was removed rather than re-pointed at a wording nobody
  has verified. The caption still shows inside the embedded page.
- **Internal surfaces were removed from the UI.** The Representative Model Check
  strip (Firecrawl status, mappings-monitored counters, scrape timestamp) and
  both `Show diagnostics` disclosures are gone, taking the feed-integrity panel
  and the illustrative-data toggle with them. Endpoint paths, raw exception text
  and the `HISTORY_KV` binding name no longer appear on screen. Methodology
  footnotes and every coverage marker were kept — they explain the data rather
  than the machinery.
- **The model-pricing basis caption is a neutral note, not an alarm.** The amber
  banner that announced the 2026-07-10 change was removed at the owner's request.
  What replaced it is a plain grey caption above the Quarterly Pricing Matrix,
  carrying the server's account of what changed and when, and acting as the
  legend for the `†` marker on post-change prices.

  Those two must ship together. An earlier pass removed the caption AND the
  dagger (self-consistent); a later one restored the dagger without its caption,
  leaving a bare marker with no key on screen — exactly the outcome the removal
  was meant to avoid. Repaired. If either is ever removed again, remove both.

  **Growth spanning the change is computed, not refused.** It is LINKED: a model
  the change moved is compared at its reported price times the inverse of the
  exact detected factor, which is its figure on the earlier measure. Growth is
  refused only where a model has no earlier figure to link to — a model first
  listed after the change — and those cells read `measure changed`. The
  displayed LEVEL is still the figure the source reports today, so a touched
  model shows a halved dollar amount beside a roughly flat percentage; that pair
  is correct, and the caption is what explains it. The GPU tab keeps its own
  separate basis handling, and there growth across the change IS refused.
- **The two pricepertoken proxies inject extra CSS** to hide the upstream's own
  promo bar, newsletter signup and paid sponsor slots. Anchored on structure and
  `rel="sponsored"`, never on sponsor names, and scoped so the pricing table,
  the chart, the New Model Releases timeline and the `Last updated` stamp all
  survive — verified in a browser against the live upstream.

- **`/api/provider-pricing-matrix` is edge-cached.** It downloads ~35 MB from
  eight upstream providers to emit 6.6 KB and used to do that on every request:
  it set `s-maxage`, but Pages Functions ignore `s-maxage` unless the handler uses
  the Cache API itself. `functions/api/_edge-cache.js` wraps it in `caches.default`.
  Measured on a preview deploy: 0.09s served from cache against a 2.3-4.0s
  baseline, bodies byte-identical to the uncached ones. `metric`, `weight` and
  `group` are all in the cache key; the client's `b=<build hash>` is deliberately not, since
  it does not change the body and a caller-controlled key component would let
  each distinct value trigger another fan-out. The cache is per-PoP, so the
  first reader in each region still pays cold cost.
- **Three client fetches key on the build hash instead of the clock.** The old
  `?v=<5-minute bucket>` minted a new URL every five minutes: 13 ms from browser
  cache inside a bucket, 3,513 ms the moment it rolled over, for data that
  changes daily. The hash reaches the BROWSER cache only: `_edge-cache.js`
  builds its key from the named params plus `CACHE_SCHEMA` and deliberately
  ignores `b`, so a caller cannot trigger an upstream fan-out. Bump
  `CACHE_SCHEMA` to invalidate the edge. The peer matrix sets `max-age=3600`
  internally, which the edge wrapper rewrites to the `browserTtl` it is given.

- **The page auto-refreshes and the cache lifetimes are shorter.** google-dash
  fetches once on mount and never again. It also caches the provider matrix
  upstream for 6 h and the peer matrix for 24 h; both are 1 h here, because
  edge caching now does the load-shedding those long TTLs were paying for. See
  [Freshness](#freshness--how-current-the-numbers-are).

**Figures have since diverged, deliberately.** This was true when the split was
made; it is not true now. The correctness work of 2026-09-21 changed how several
numbers are computed here — the change-of-measure refusal in
`_model-price-basis.js`, like-for-like provider growth, and the day-selection and
attribution rules in `pricing-share-signal.js`. Each fixes how this repo selects
and aggregates the values the source published; none rewrites one. google-dash
has not received them, so the two dashboards WILL disagree on model price changes
and on the "Biggest price cut" headline until it does. The proxy changes remain
presentational CSS only, and `functions/ppt-api/[[path]].js` is still copied from
google-dash unchanged.

---

## Shared KV, sole writer

This dashboard binds `HISTORY_KV` to namespace
`322b0ca12e874e6a8568126e182e59f5` — **google-dash's namespace**. That is
deliberate. It means:

- No pipeline to build, no backfill to run. Full history from 2026-04-21 is
  there the moment the binding is set.
- The two dashboards can never disagree, because there is only one set of
  numbers.

**google-dash is the sole writer.** Two deployments writing to one namespace
corrupts `index:days` and breaks *both* dashboards. So every write path in the
copied endpoints was removed here:

| Endpoint | Upstream behaviour | Here |
|---|---|---|
| `/api/gpu-hardware-pricing-history-refresh` | a `GET` writes `day:*` and `index:days` | **not deployed** |
| `/api/openrouter-model-usage` | a `GET` banks the current ISO week | read-through capture **disabled** |
| `/api/openrouter-chart-weekly` | `POST ?capture=1` writes the series | `POST` handler **removed** |

Those three removals are what keeps this repo read-only, and each carries a
comment saying so. They are no longer the only backend divergence: of the 27
Functions files shared with google-dash, 13 have been modified here and 7 are new
(`_edge-cache.js`, `_gpu-tracked-skus.js`, `_gpu-weekly-history.js`,
`_model-openness.js`, `_model-price-basis.js`, and the Compute Forward Curve pair
`gpu-forward-curve.js` + `_forward-curve.js`). The forward-curve route is the one
new endpoint that reads neither KV nor the shared store — it fetches Polymarket
(and, only when `ORNN_LICENSE_OK` is set, Ornn) live and edge-caches the result.
See [Divergence from google-dash](#divergence-from-google-dash).

There are no capture scripts, cron triggers, scheduled workers, fixtures,
migrations or backfills here, and **no `.github` directory at all**. There is one
seed file — `functions/api/_openrouter-chart-seed.js`, a bootstrap snapshot for
the OpenRouter weekly series. It is read-only and never written back; captured
weeks in KV override and extend it. It is stale (captured 2026-05-20) and the
endpoint falls back to it silently, so a series dated May 2026 means the KV
series is empty, not that the market stopped moving.

If a series looks stale, the fix belongs in google-dash. Not here.

---

## Third-party embeds need root-level asset routes

All three tabs embed a live third-party page through a reverse proxy, and those
proxies deliberately **do not rewrite URLs** for assets — the embedded page keeps
asking our own origin for its stylesheets, scripts and payload. That only works if a matching route
handler exists at the **root** of `functions/`, not under `functions/api/`:

| Route | Serves | Needed by |
|---|---|---|
| `functions/_nuxt/[[path]].js` | pricepertoken.com Nuxt JS, CSS, fonts | Model Pricing → Pricing Matrix (default view) **and** Pricing History |
| `functions/_payload.json.js` | pricepertoken.com hydration payload | same |
| `functions/static/[[path]].js` | getdeploying.com CSS, fonts, images, Alpine bundle | GPU Hardware Pricing → Infra Monitoring |
| `functions/ppt-api/[[path]].js` | api.pricepertoken.com JSON for the pricing-history chart | Pricing History → Open Router Pricing History |
| `functions/cdn-cgi/[[path]].js` | 204 sink for Cloudflare analytics beacons | all three embeds |
| `functions/ingest/[[path]].js` | 204 sink for PostHog analytics | all three embeds |

**These fail silently if missing**, and worse than a 404. The proxies inject error
suppression that swallows chunk / hydration / network errors, and an iframe's `onError`
cannot fire when the document itself returns HTTP 200. A missing root route does not even
404: Pages falls back to serving `index.html`, so the request returns **HTTP 200 with the
dashboard's own HTML in it** — an XHR expecting JSON throws in `JSON.parse` and the
suppression eats it. Measured on `/ppt-api/*` before its handler existed: 200, 384 KB,
the SPA shell. So there is no error card and no Retry button: the embed renders as raw
unstyled HTML with dead controls, or silently empty charts.

If you ever add another proxied embed, check what origin-relative URLs the upstream page
requests at runtime. A closed JS *import* graph does not prove a closed *route* graph.

Two root routes in google-dash are deliberately **not** carried over, because the embed
that needs them is out of scope: `_next/` and `images/` serve the OpenRouter rankings
embed (AI Adoption tab). `ppt-api/` was on that list until the Pricing History tab
landed — it serves the pricing-history chart and is now required.

---

## The 2026-07-28 GPU basis change — solved at the source

getdeploying.com changed its page layout on 2026-07-28. Before that date the
listing's price for a GPU was the **floor** (cheapest vendor); from that date it
is the **vendor median**. No captured day carries both, so in the daily KV
snapshots every period before the change could only be compared with periods
before it — MoM/QoQ/YoY across July read *measure changed*, and the capture
itself stopped on 2026-09-16 after a 20-day hole. The long header comment in
`functions/api/_gpu-price-basis.js` has the full diagnosis.

The investor views (Financial Correlation, and the Infra tab's quarter view) now
read getdeploying's **own weekly price history** instead —
`/dataset/gpu-prices/<gpu>.json`, CC BY 4.0, the "Get the data" link under
each GPU's price chart. It publishes a weekly on-demand min / median / max per
GPU, and its median never changed meaning: H100 reads $2.99, $2.89, $2.99, $3.11
through July 2026 with no step. Its `provider_median_price` is the figure the
listing has shown since 2026-07-28 (H100 $3.34 against the listing's $3.40), so
the views keep the measure they had after the change and gain it before.
`functions/api/_gpu-weekly-history.js` applies each week to its seven days and
feeds the existing period logic, so every rule downstream is unchanged and no
period is ever a change of measure. A GPU whose file cannot be read falls back
to its captured snapshots on its own (`source.fallbackSKUs`); the daily view
stays on the snapshots.

**The free dataset is a trailing twelve months** (from 2025-09-22 today; the
full history since 2024-07 is in getdeploying's paid API). As the window moves,
the oldest weeks drop out, so YoY never has a full year-ago quarter to compare
with from this file alone. To keep history and get YoY, the weekly figures need
banking as they arrive — which belongs in google-dash, the store's sole writer.

---

## The 2026-07-10 model-price change — also not a market move

On 2026-07-10 pricepertoken's figure for 13 Google and 10 OpenAI models fell
to **exactly half** on the same day (Gemini 2.5 Pro $1.25 -> $0.625 after a year
flat; GPT-5 mini $0.25 -> $0.125). Two vendors do not reprice two dozen models
by one identical factor on one day: the source changed which price it reports.
The long header comment in `functions/api/_model-price-basis.js` has the full
diagnosis, and every model-price read goes through that module.

- The date is **detected from the rows**, not hard-coded: a day on which at
  least 5 standard SKUs step by the same exact factor, one direction, and at
  each provider counted those steps are at least 80% of that provider's own
  price moves that day (so an unrelated provider repricing the same day cannot
  hide it). A lone model's real cut (Gemini 3.6 Flash, 2026-08-14) does not
  qualify.
- A model is touched only by its OWN exact step across that date. GPT-5, GPT-4o,
  every Gemma and all of Anthropic are untouched and compare normally. A model
  first listed on or after the date at Google or OpenAI (the GPT-5.6 family,
  Gemini 3.6 Flash) is placed on the new measure: nothing shows otherwise.
- Each period's LEVEL averages one measure, and prices after the change are
  shown exactly as reported, marked with a dagger. `original_*` fields are not a
  fix: they never move.
- QoQ / MoM / YoY across the change are **linked**: each model the change moved
  is compared at its reported price times the inverse of the change's exact
  factor (x2), which is what the source would have reported before it — to the
  cent, since the step was detected as exact. `linkOf` in
  `_model-price-basis.js` gives every observation its link and every period its
  earlier-measure level; the peer matrix, the frontier reference, the provider
  matrix (like-for-like, both weightings) and the read-through all use it.
  Google's 2026-Q3 QoQ is -0.1% over 24 models and OpenAI's 0.0% over 60,
  where both used to read *measure changed*.
- A model first listed after the change (GPT-5.6 Sol) has no earlier figure to
  link to. A change resting on one still reads **measure changed** — today six
  cells of OpenAI's frontier reference, where GPT-5.6 Sol took over from
  GPT-5.5 Pro in July.

---

## The usage-weight gate — expect withheld cells

`/api/openrouter-model-usage` currently reports `weeksStored: 0`. It banks the
full ~500-model ranking only on Mon/Tue, because that is when a trailing week
coincides with a completed ISO week. Until weeks accumulate,
`overlayRichModelWeeks()` in `provider-pricing-matrix.js` falls back to the
top-9 weekly chart, so usage-weighted coverage is low — OpenAI is measurable at
only 2–16% of its own volume — and some cells are withheld with a `gate` reason.

This is correct, intentional behaviour. The withheld cells and the coverage
labels are the honest answer. Where a ratio exists to scale from, a withheld
cell shows an estimate in the Avg view, and QoQ / YoY are taken from that same
figure so the three views of one series agree — the hover names which quarter
is an estimate and gives the like-for-like list-price change beside it. The thresholds in `_usage-weights.js` are:

```js
export const MIN_WEIGHTED_MODELS = 2;
export const MIN_COVERAGE        = 0.15;
export const MAX_TOP_WEIGHT_SHARE = 0.85;
```

Do not remove the gate, fabricate weights, or raise `MIN_COVERAGE` to force
cells through.

---

## Working on this repo

### You must run `npm run build` before committing

`index.html` is a **committed single-file artifact**: a hand-maintained head, an
inline bootstrap, and one minified esbuild IIFE bundle. `wrangler.toml` sets
`pages_build_output_dir = "./"`, so **Cloudflare runs no build**.

Editing `js/dashboard.jsx` alone changes nothing in production. The bundle must
be re-spliced into `index.html` and committed alongside the `.jsx` change:

```bash
npm install
npm run build        # re-splice the bundle into index.html
npm run build:check  # must print "index.html is up to date"
npm test             # 175/175
```

`npm run build:check` is deterministic, so it is a reliable staleness guard.
Run it before every commit.

### Layout

```
functions/api/     Cloudflare Pages Functions — the read-only API, over KV
functions/ppt-api/ root-level proxy for the pricing-history chart's own API
js/dashboard.jsx   the only React source (React 19 + Recharts)
js/.dashboard-entry.jsx  mounts it
index.html         committed pre-built artifact — regenerate, never hand-edit
scripts/build-dashboard.mjs  the splicer
```

`js/dashboard.jsx` began as a verbatim splice of google-dash's dashboard source,
plus `PPTHistoryIframe` taken out of range so the pricing-history chart could
travel with the block it belongs to. The hand-written code is `App()` and
`PricingHistoryTab` at the end of that file; both carry header comments saying
so.

The exact line-number map this section used to carry has been removed rather
than left to rot: the file has been edited substantially since the split, so the
boundaries it named no longer fall where it said. Use `git log -- js/dashboard.jsx`
and the per-section banner comments. See
[Divergence from google-dash](#divergence-from-google-dash).

### Deliberately not built yet

Structural room is left for these; none of them exist:

- side-by-side comparison view
- forward curves (3M / 6M / 12M)

---

## Cloudflare setup (one time)

There is no deploy workflow. Cloudflare Pages Git integration deploys on push,
the same way google-dash does.

1. Cloudflare dashboard → Workers & Pages → Create → Pages → Connect to Git
2. Select `ceekay-munshot/AI-Compute-Pricing`, production branch `main`
3. Framework preset **None**, build command **empty**, output directory `/`
   (`index.html` is pre-built and Cloudflare must **not** run a build)
4. Save and Deploy
5. Settings → Bindings → add KV namespace binding: variable name `HISTORY_KV`,
   namespace id `322b0ca12e874e6a8568126e182e59f5` — for **both Production and
   Preview**. Preview left unbound makes
   `/api/gpu-hardware-pricing-history`'s `env?.HISTORY_KV` guard show the
   "Quarter service temporarily unavailable" banner on preview deploys — but that
   tell no longer fires reliably, because the quarter view now reads
   getdeploying's weekly file and usually renders without KV, so a forgotten
   preview binding can pass unnoticed. Check `/api/history?meta=true` on the
   preview URL instead: it needs KV and fails loudly without it.
6. Redeploy once so the binding takes effect
7. Allowlist the resulting `*.pages.dev` domain

After that, every push to `main` auto-deploys. No further manual steps.
