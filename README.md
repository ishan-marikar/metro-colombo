# Metro Colombo

Find your next Lanka Metro bus around Colombo, and watch it come to you.

**[Open the app](https://metro.manasa.ai)** · [API docs](https://metro.manasa.ai/docs) · [Fleet data](https://metro.manasa.ai/data) · [`llm.txt`](https://metro.manasa.ai/llm.txt)

A free, open-source trip planner and live bus map for Lanka Metro Transit
(LMT-GO / SmartMetro). No account, no NIC, no app store. Open the link and
plan your trip.

Not affiliated with Lanka Metro Transit, Smart Metro or the official LMT GO
app. For trip planning only, not tickets or official service information.

## Why this exists

I wanted my mom to take the Metro bus that starts at the junction near our
place instead of standing and sweating on a private bus. She can find her way
around her phone, but she found the official LMT-GO app difficult and
unintuitive. A couple of foreign friends living in Sri Lanka couldn't use it
at all, because it asks for an NIC and personal details before it shows you
where a bus is.

So I reverse engineered the app and built this: the same routes, timetables
and live positions, in a web page anyone can open without signing up.

## What it does

- **Plan a trip.** Pick where you are (or let it find the nearest stop) and
  where you're going. It tells you which bus to take, where to change, where to
  get off, what it costs and when it leaves. Recent trips are one tap away.
- **See the buses live.** Every bus on the road, on the map, moving along its
  route, refreshed every 5 seconds.
- **Follow your bus.** Tap any bus to see the stop it's at, the next stop and
  how many stops until yours, like the indicator inside the bus. A shared link
  opens the same view on someone else's phone.
- **Know when it's packed.** Buses bounce on the map as they fill up. The
  fuller the bus, the harder it bounces.
- **Driver view.** A third-person camera that chases the bus you're following.
  There is no good reason for this. It's fun.
- **Browse routes.** Each route's stops in order, both directions, and the
  buses on it right now. Every route and every stop also has its own page,
  such as [`/routes/CM01`](https://metro.manasa.ai/routes/CM01) and
  [`/stops/battaramulla`](https://metro.manasa.ai/stops/battaramulla), in
  English, Sinhala and Tamil.
- **Your language.** English, Sinhala and Tamil, plus Hindi, Russian, Chinese,
  Japanese, German, French and (as a joke) Latin. Stop search works in English,
  Sinhala and Tamil.
- **Festive touches.** On Sri Lankan holidays the map dresses up, from Vesak
  lanterns to Christmas trees. You can turn them off.

It works on any phone with a browser and can be added to your home screen.

## For developers and data people

Everything the app shows is open to you too, free and without a key.

**The API.** Routes, stops, route shapes, journey plans, fares and live bus
positions as JSON with open CORS. See [`/docs`](https://metro.manasa.ai/docs),
or [`/llm.txt`](https://metro.manasa.ai/llm.txt) if you're pointing an AI at
it. There are no payment or ticketing endpoints and there never will be.

```bash
curl https://metro.manasa.ai/api/routes
curl 'https://metro.manasa.ai/api/journey?from=MMC-1&to=MCC5'
curl https://metro.manasa.ai/api/live
```

**GTFS (partial).** A static GTFS zip with `agency`, `routes`, `stops` and
`shapes` is listed under `gtfs/static` in
[the reference manifest](https://data.metro.manasa.ai/reference/manifest.json),
and GTFS-Realtime vehicle positions are at
`https://data.metro.manasa.ai/live/vehicles.pb`. There are no trips, stop
times or calendar yet, so trip planners that need a complete feed can't use
it; it's enough to draw the network and the buses on it.

**The fleet archive.** Every bus position since 12 October 2026 is recorded
and published as Parquet with a DuckDB catalog on top, except between 21 October and
9 December 2026: this site's access to the live feed was taken away, and
recording started again once Lanka Metro Transit reworked their system and the
site moved to their guest tokens. Query it from your
laptop or straight from the browser on the [Data page](https://metro.manasa.ai/data):

```sql
ATTACH 'https://metro.manasa.ai/' AS metro;
SELECT route_code, count(DISTINCT bus_id) FROM metro.fixes_today GROUP BY ALL;
```

Bus bunching, real gaps between buses at a stop, which routes run late: it's
all in there. See [Fleet archive](#fleet-archive) for how it's built.

## How it works

```mermaid
flowchart LR
  LMT["LMT-GO backend"]
  Fleet["Fleet<br/>(one Durable Object)"]
  R2[("R2<br/>metro-data")]
  Compactor["Hourly compactor<br/>(Container)"]
  Worker["Worker"]
  Browser["Browser"]
  DuckDB["DuckDB"]

  LMT -->|"guest token,<br/>protobuf fleet snapshot"| Fleet
  Fleet -->|"live + reference files,<br/>every position"| R2
  Fleet -->|"starts hourly"| Compactor
  Compactor -->|"Parquet + DuckDB catalog"| R2
  Fleet -->|"live snapshot"| Worker
  R2 -->|"reference files"| Worker
  Worker -->|"network + timetable"| LMT
  Worker -->|"via CDN"| Browser
  R2 -->|"Parquet"| DuckDB
```

- **No account needed.** The operator now exposes an unauthenticated
  `/public/network` and `/public/timetable`, and mints a short-lived guest token
  for the protobuf fleet snapshot. A single **Fleet** Durable Object polls that
  snapshot and records the archive; visitors never log in and no customer
  session is stored.
- **Publish, don't serve.** Live positions and reference data (routes, stops,
  shapes, GTFS) are written to R2 as files and served through the CDN. Journey
  search runs per request over the published network and timetable. Readers
  cost almost nothing and never touch the upstream.
- **Runs anywhere.** The domain lives in plain Effect-TS packages with no
  Cloudflare or Node imports. `apps/cloudflare` wires them to Workers, Durable
  Objects and R2; `apps/node` wires the same packages to one Node process and
  any S3-compatible bucket.

Cost and lock-in: production runs on Workers Paid ($5 a month), within its
included usage apart from roughly $1 a month of Container time for the
compactor. Durable Objects, R2, the Cache API and Workers Assets are
Cloudflare-specific; `apps/node` is the way out.

## Run it locally

Requires Node.js **22.19+**. `apps/node` runs the whole site in one process,
from the same packages the production Worker uses.

```bash
npm install && npm --prefix web install
npm --prefix web run build             # the server also serves the built UI
cp apps/node/.env.example apps/node/.env
npm --workspace @metro/node run replay:prepare -- --date 2026-10-12 --out .fleet-data
npm start                              # -> http://127.0.0.1:8789
```

The example config replays a real recorded day of buses and reads routes and
journeys from metro.manasa.ai, so you don't need an LMT-GO account. Routes
answer a few seconds after start, once the first reference publish lands.

For live data with no account, set `LIVE_FEED=guest` and `UPSTREAM=public` in
`apps/node/.env`. The server mints a guest token, polls the protobuf fleet
snapshot every 5 s, and reads routes, stops, places and timetables from the
unauthenticated public API. The production host must be reachable from where
the server runs; use `METRO_RELAY_URL` if it is not.

`npm run dev` restarts the server on changes. For UI work, run
`npm --prefix web run dev` (http://localhost:5173) next to it; Vite forwards
`/api/*` to port 8789. Add `-- --host` to try it on a phone on the same
network.

### Docker

The `Dockerfile` builds `apps/node` and the UI into one image:

```bash
docker build -t metro .
docker run -p 8789:8789 --env-file apps/node/.env -v metro-state:/data metro
```

The `/data` volume keeps the Fleet's session and, without an S3 bucket, the
published files and the archive.

### On Cloudflare

See [`apps/cloudflare/README.md`](apps/cloudflare/README.md) for the Worker,
its secrets, staging and the compactor container.

## Contributing

Issues and pull requests are welcome, from bug reports to translations.

- Read [`AGENTS.md`](AGENTS.md) for the house rules (it doubles as the guide
  for AI coding agents). The short version: no needless comments, all
  user-facing text goes through Lingui, pure logic goes in `web/src/lib/` with
  tests, and respect `prefers-reduced-motion`.
- Run the checks below before sending a pull request.
- Translators: see [Translations](#translations). Sinhala and Tamil fixes are
  especially welcome.

### Checks

```bash
npm run typecheck                  # packages and the Node app
npm test                           # package and Node app tests (node:test)
npm --prefix web test              # frontend tests (Vitest)
(cd web && npx tsc --noEmit)       # frontend types
npm --prefix web run build         # production bundle
npm --prefix web run format:check  # Prettier, with Tailwind class ordering
(cd apps/cloudflare && npx vitest run)  # Worker tests
```

### Translations

Interface text uses [Lingui](https://lingui.dev). Write English in the code
with the `t` or `<Trans>` macros; the English text is also the message's key.
After adding or changing any English text, update the catalogs:

```bash
npm --prefix web run i18n:extract  # syncs web/src/locales/*/messages.po
```

Translate each new entry in every catalog under `web/src/locales/`, one per
language (any gettext editor works). Keep every `{placeholder}` and
`<0>tag</0>`; the order may change to suit the language. Plurals use ICU
syntax, e.g. `{count, plural, one {# stop} other {# stops}}`.

The production build fails if a catalog entry is untranslated, and the
frontend tests fail if a translation drops or renames a placeholder. Neither
notices English text that hasn't been extracted yet, so run `i18n:extract`
before building. Stop and place names come translated from the API, not from
the catalogs.

## Project layout

```
packages/
  core/              domain: schemas, params, GTFS, archive rows, ports (no runtime imports)
  upstream/          LMT-GO clients: guest token, live feed, public reference, replay, proxy
  fleet/             the Fleet: live snapshot, recorder, alerts
  publisher/         writes reference files and GTFS to the object store
  api/               HTTP routes: reference, journey, live, status, catalog
apps/
  cloudflare/        Worker, Fleet Durable Object, compactor container (production)
  node/              the same packages in one Node process (npm start), with replay and a compat diff
tests/               checks across packages: the archive contract and runtime boundaries
ops/archive/         hourly compactor: daily Parquet, the DuckDB catalog and usual ride times
ops/places/          builds the place search and walking files in web/public/osm
web/                 React + Vite UI (TanStack Router/Query, MapLibre, three.js, Tailwind CSS v4, Lingui)
  src/components/    panels, journey results, stop picker, map, bus card
  src/state/         transit data, trip, live buses, selection, routes, map layers
  src/lib/           pure logic, unit tested
  src/occasions/     festive themes and stop decorations
  src/locales/       translation catalogs
  tests/             frontend tests
```

## Reference

### API

All endpoints are `GET`, return JSON, allow public CORS and live under `/api`.
Stop references accept a `stop_code` (e.g. `MMC-1`) or a stop UUID. Errors are
`{"error": "…"}` with status 400 (bad request), 404 (unknown route or path) or
502 (upstream unavailable).

| Path                           | Cache (fresh → stale) | Description                                                                     |
| ------------------------------ | --------------------- | ------------------------------------------------------------------------------- |
| `/api/health`                  | none                  | liveness and upstream reachability                                              |
| `/api/routes`                  | 12 h → 7 d            | all routes (code, English name, colour, directions)                             |
| `/api/routes/:code`            | 12 h → 7 d            | one route, e.g. `/api/routes/CM01`                                              |
| `/api/routes/:code/stops`      | 12 h → 7 d            | stops; `?direction=forward\|reverse\|0\|1\|<direction_id>`                      |
| `/api/routes/:code/geometry`   | 24 h → 30 d           | GeoJSON path; same `direction` values, defaults to the first                    |
| `/api/journey?from=&to=&date=` | 60 s → 10 min         | journey options; `date` is optional `YYYY-MM-DD` (default today)                |
| `/api/departures?stops=&date=` | 60 s → 10 min         | a day's scheduled departures from up to 12 comma-separated stops                |
| `/api/trips?direction=&slot=`  | 60 s → 10 min         | one bus's trips today in one direction, with a time per stop; optional `date`   |
| `/api/live`                    | live snapshot         | latest bus positions, and `age_ms` since the last update                        |
| `/api/eta?bus=`                | live                  | the arrival-time model's estimate for one bus's next stops, or `null`           |
| `/api/places`                  | 24 h → 7 d            | landmarks with their nearest stop (`stop_code`, `stop_id`) and walking distance |

`/api/journey` takes one of two extra parameters. `arrive_by=HH:MM` (Colombo
time) puts the journeys that arrive in time first, latest departure first, then
a few that arrive after. `last=1` returns the latest departures on the day's
timetable. Buses late in the evening are often scheduled without running, so
don't present one as a promised last bus. `fallbacks` lists the next bus from
the same stop for options whose next one isn't already in `options`, and
`coverage.missing_routes` names routes whose timetable couldn't be loaded.

Upstream data is served stale when a refresh fails, so the API keeps answering
through an upstream outage.

**Live positions.** The Fleet polls the operator's public fleet snapshot (the
protobuf the official app reads, with a guest token) every 5 s; a bus silent for 60 s is dropped. `success` reports whether the feed
is connected, so an empty list from a connected feed means no bus is
reporting, not an outage. `age_ms` is how long ago the current positions
arrived: polling `5000 − age_ms` later picks up the next update as it lands,
which is what the UI does. Positions are corrected for a known upstream fault
that offsets some fixes by one degree, and carry `route_code`.

#### Example journey response

```jsonc
{
  "from_stop": {
    "id": "4351f529-…",
    "stop_code": "MMC-1",
    "stop_name_en": "Makumbura",
    "latitude": 6.840692,
    "longitude": 79.975769,
  },
  "to_stop": {
    "id": "6d168504-…",
    "stop_code": "MCC5",
    "stop_name_en": "Pannipitiya",
    "latitude": 6.84614,
    "longitude": 79.94917,
  },
  "date": "2026-10-07",
  "options": [
    {
      "departure_time": "2026-10-07T10:30:00+05:30",
      "arrival_time": "2026-10-07T10:40:00+05:30",
      "total_minutes": 10,
      "rides": 1,
      "transfers": 0,
      "total_fare": {
        "full_amount": 85,
        "half_amount": 85,
        "complete": true,
        "category_assumed": false,
      },
      "legs": [
        {
          "kind": "ride",
          "ride": {
            "route": {
              "id": "…",
              "code": "CM03",
              "name": "Makumbura - Kadawatha",
            },
            "bus": { "id": "…", "registration_number": "WP-NE-6503" },
            "board": { "stop_code": "MMC-1", "stop_name_en": "Makumbura" },
            "alight": { "stop_code": "MCC5", "stop_name_en": "Pannipitiya" },
          },
        },
      ],
    },
  ],
}
```

Responses carry more upstream fields than shown (for example `leave_at`,
`time_basis`, per-ride `fare` and every intermediate stop with scheduled and
live times). Journey payloads are passed through from the operator and may
gain fields.

### Data model

- **Routes** (CM01–CM06, CM08) each have two directions, each with its own
  ordered stop list and GeoJSON path.
- **Stops** carry `stop_code`, trilingual names (`stop_name_en` / `_si` /
  `_tm`), `sequence_number` and coordinates. The same physical stop has a
  separate id and code for each direction.
- **Live buses** report `id`, `lat`, `lng` and, when known, route, direction,
  registration, heading and occupancy.
- **Fares** are stop-pair based and come with each journey option
  (`full_amount` / `half_amount`, LKR).
- **Journey options** list `ride` legs (route, direction, assigned bus,
  board/alight stops) and `move` legs for the walk between transfer stops.
  The assigned bus covers a whole day of departures, so it may be live on an
  earlier run.

### Fleet archive

Every live position is recorded into gzipped five-minute chunks on R2, plus a
rolling `today/live.ndjson.gz`, and never read back by the server. An hourly
compactor (`ops/archive/`, Python and DuckDB, run in a Cloudflare Container)
turns finished days into zstd Parquet, writes today's earlier hours to one
file, and publishes a small DuckDB catalog of views over all of it. Readers
fetch Parquet straight from R2's public domain.

To run your own with `apps/node`, point it at an R2 bucket (`S3_ENDPOINT`,
`S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY`, `ARCHIVE_BUCKET`) and set
`PUBLIC_DATA_URL` to the bucket's public domain. Then run
`ops/archive/compact.py` hourly (its `Dockerfile` builds an image) with
`ARCHIVE_ROOT=r2://<bucket>`, `ARCHIVE_PUBLIC_URL` (the same public domain)
and `ARCHIVE_R2_ACCOUNT_ID`, `ARCHIVE_R2_ACCESS_KEY_ID` and
`ARCHIVE_R2_SECRET_ACCESS_KEY`; the compactor speaks R2 only. Give the bucket a CORS rule allowing `GET` and `HEAD` with
`Range`, `If-Match` and `If-Range` from any origin so the browser shell can read it, leave `ETag` out of the
exposed headers until [duckdb-wasm#2306](https://github.com/duckdb/duckdb-wasm/issues/2306) is fixed, and don't let your
CDN cache 404s for `.parquet` files.

#### Timetables and segment times

Each hourly reference publish also keeps the day's timetables, bus assignments
included, at `raw/timetables/<date>/<HHMM>.json`. `ops/archive/segments.py`
works out stop-to-stop travel times from the stops each bus reports passing
(fixes from 9 December 2026 on); it runs by hand for now. Together they let
measured arrivals be compared with what riders were shown.

#### Models

`ops/ml/` holds models trained on a local copy of the archive: arrival times
(LightGBM), wait-or-walk choices, road disruptions, what each bus is doing,
and where riders board and get off. `uv run python fetch.py` copies the
archive to `ops/ml/data/`; each model runs with `uv run python <model>.py`
and has a `test_<model>.py`. None of them run in production yet.

#### Usual ride times

After the catalog, the compactor works out how long buses took between two
checkpoints (`ops/archive/history.py`, currently Pannipitiya to Wijerama on
CM01) and publishes `stats/rides.json`. Each finished day is read once and kept
under `stats/rides/`; neither file names a vehicle. An hour of the day is
published only with at least 30 rides on 5 comparable days, with weekdays,
Saturdays, Sundays and public holidays kept apart. A failure here is logged and
leaves the archive as it was.

Ride times come from bus positions and haven't been checked against a stopwatch
at the roadside. Before adding a pair to `PAIRS`, compare its passages with the
traces, and pick checkpoints on straight road away from terminals.

Run the checks with `python test_history.py`, `python test_compact.py` and
`python test_segments.py` from `ops/archive/`.

### Places and walking paths

Place search and walking routes run in the browser on two files built from
OpenStreetMap, covering 1 km around the stops of CM01. To refresh them, download
a Sri Lanka extract from Geofabrik and run:

```bash
pip install duckdb
python ops/places/build.py --pbf sri-lanka.osm.pbf --stamp 2026-12-19 --routes CM01
python ops/places/test_build.py
npm --prefix web test -- placeReview
```

The script keeps the previous version; `python ops/places/build.py --rollback`
goes back to it. Either change takes effect with the next web deploy. The files
are under the ODbL, so keep the OpenStreetMap credit next to the results.

### Fleet admin and relay

`GET /fleet/status` shows the feed state and archive backlog, and
`POST /fleet/restart` restarts the Fleet instance so a deploy or a changed
setting takes effect. Both need `Authorization: Bearer <FLEET_SECRET>`; with a
wrong secret, or with `FLEET_SECRET` unset, they answer 404.

The guest token lasts about 15 minutes and is renewed before it expires. When
minting one or reading the snapshot fails, the feed backs off from 10 s up to a
minute between attempts, so a rate limit (`GUEST_TOKEN_RATE_LIMITED`) is never
hammered.

If the operator refuses calls coming from where the Fleet runs, point
`METRO_RELAY_URL` at a small relay outside that network and give it the same
`METRO_RELAY_SECRET`. The relay must forward only
`/user-service/api/v1/auth/guest-token`, `/fare-service/api/v1/*` and
`/ticketing-service/api/v1/fleet/snapshot`, and strip the secret before
passing the call on.

### Configuration

`apps/node/.env.example` lists every variable with its default. The main ones:

| Variable                                  | Default                             | Purpose                                                                                    |
| ----------------------------------------- | ----------------------------------- | ------------------------------------------------------------------------------------------ |
| `LIVE_FEED`                               | none (required)                     | `guest` for the public protobuf snapshot, or `replay` a recorded day                       |
| `UPSTREAM`                                | none (required)                     | `public` for `/public/network` + `/public/timetable`, or `proxy` another instance's `/api` |
| `UPSTREAM_PROXY_URL`                      | none                                | the instance to proxy, e.g. `https://metro.manasa.ai`                                      |
| `PUBLIC_DATA_URL`                         | none (required)                     | public URL of the data bucket, for the DuckDB catalog                                      |
| `PUBLIC_SITE_URL`                         | `https://metro.manasa.ai`           | the address search engines are pointed at, in page links and the sitemap                   |
| `FLEET_SECRET`                            | none (admin endpoints off)          | the bearer for `/fleet/status` and `/fleet/restart`                                        |
| `METRO_RELAY_URL` / `METRO_RELAY_SECRET`  | none (call upstream directly)       | relay for the guest token, network and snapshot calls                                      |
| `ALERT_WEBHOOK_URL`                       | none (log only)                     | where feed and archive alerts are POSTed, e.g. an ntfy topic                               |
| `DATA_DIR` / `FLEET_STATE_PATH`           | `.fleet-data` / `.fleet-state.json` | local storage and the Fleet's state                                                        |
| `S3_ENDPOINT` / `S3_*` / `ARCHIVE_BUCKET` | unset (local files)                 | an S3-compatible bucket such as R2 instead of `DATA_DIR`                                   |
| `HOST` / `PORT`                           | `127.0.0.1` / `8789`                | listen address; set `HOST=0.0.0.0` to accept other machines                                |
| `WEB_DIST`                                | `../../web/dist`                    | built UI served next to the API                                                            |
| `OTEL_*`                                  | unset (no telemetry)                | traces, logs and metrics over OTLP                                                         |

`VITE_GA_MEASUREMENT_ID` is read when building the UI, not by the server; see
[Analytics](#analytics).

### Analytics

Analytics are off unless the UI is built with `VITE_GA_MEASUREMENT_ID`
(`VITE_GA_MEASUREMENT_ID=G-… npm --prefix web run build`, or
`docker build --build-arg VITE_GA_MEASUREMENT_ID=G-… .`). With an id, the UI
asks each visitor once, on first load, whether usage may be counted; "Allow"
and "No thanks" are equal choices, the app works the same either way, and
"Privacy choices" in the footer changes it later. Nothing is loaded from
Google until a visitor allows it. Once allowed, the UI sends page views plus a
few product events (trip searches and results, tracking and following a bus,
opening a route, using your location, changing language). Events carry route
and stop codes and day offsets, never stop names, places, coordinates or
anything typed. A stop the app picked for a saved place, a map pin or your
location is sent as `place`, and saved places stay on the device. Visitors with Do Not Track on are never asked or tracked. In
the GA property, turn off Enhanced measurement's "page changes based on
browser history events", since the app sends its own page views.

## Caveats

- The upstream APIs are unofficial and may change or rate-limit without
  notice.
- Location is used only when you press a location control. Walking times exist
  only around CM01; elsewhere the distance to a stop is a straight line.
- The basemap is OpenFreeMap's Positron style. Keep the OpenFreeMap,
  OpenMapTiles and OpenStreetMap attribution when hosting the UI.

## License

[MIT](LICENSE). Transit data belongs to its operators; the basemap is
© OpenFreeMap, © OpenMapTiles, © OpenStreetMap contributors.
