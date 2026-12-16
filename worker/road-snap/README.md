# TrackFix road-snap service

Server-side proxy and road-matching pipeline shared by the web and Android
TrackFix apps. It accepts a trace from the client, talks to the public FOSSGIS
services over fresh HTTP/1.1 connections and returns road geometry. Coordinate
correction, timestamps, sensors and elevation stay on the client.

## Routes

Public production base URL: `https://trackfix-road-snap.vercel.app`

- `GET /health` — liveness probe, returns `{ ok, service, version, routes }`.
- `POST /snap` — transparent Valhalla `trace_attributes` proxy used by the web
  app (`ROAD_SNAP_DEFAULTS.proxyUrl`); the request body is forwarded unchanged.
- `POST /road-snap` — full pipeline used by Android:
  `{ points: [{ lat, lon, timeMs? }], profile, activityType?,
  simplifyToleranceMeters? }` → `{ ok: true, version, paths, profile, service,
  stats, warnings }` or `{ ok: false, error: { code, message }, details? }`.
  The server simplifies with Ramer–Douglas–Peucker, splits into chunks of at
  most 200 points, calls Valhalla with the minimal attribute set, splits bad
  chunks down to 10 points and falls back to OSRM match where possible, then
  stitches `shape` polylines into continuous `paths` arrays of `{ lat, lon }`.

Both JSON endpoints send CORS headers (`Access-Control-Allow-Origin: *`).
Short error responses are JSON with HTTP 400/413/422/429/502/504 as described
in `docs/js/CONTRACT.md`.

## Runtime layout

- `index.js`, `road-snap.js` — Web-standard fetch handler and pipeline shared
  by all runtimes. `fetch` is always called via `globalThis.fetch` so it also
  works in Cloudflare Workers (detached calls throw "Illegal invocation").
- `api/road-snap.js`, `api/snap.js`, `api/health.js`, `lib/vercel-adapter.js` —
  Vercel Node.js Functions adapter (production deployment). The adapter runs
  the worker fetch handler and injects `fresh-fetch.js` as the outgoing HTTP
  client.
- `fresh-fetch.js` — Node HTTP/1.1 transport that opens a fresh connection per
  request (`agent: false`, `Connection: close`). The public FOSSGIS Valhalla
  endpoint can hang on reused HTTP/2 or keep-alive connections; this transport
  is what keeps repeated requests stable on Vercel.
- `vercel.json` — rewrites `/road-snap`, `/snap`, `/health` to `api/*` and
  sets function durations (`road-snap` up to 120 s, `snap` 30 s).
- `public/index.html` — tiny static page so Vercel has a build output.
- `wrangler.toml` — optional Cloudflare Worker deployment of `index.js`; the
  `*.workers.dev` domain is not reliable from every network.

## Local run and tests

Node tests (no external dependencies):

```sh
cd worker/road-snap
npm test
```

Tests cover RDP/chunking/stitching, Valhalla/OSRM responses, rate limit and
network failures, the Workers-safe `globalThis.fetch` call, `fresh-fetch` and
the Vercel adapter rewrite/request/response mapping.

Vercel deployment (local CLI):

```sh
cd worker/road-snap
npx vercel --prod
```

The current project was deployed through the Vercel REST API (`POST
/v13/deployments` with inline files) under the `trackfix-road-snap` project;
the public production base URL is `https://trackfix-road-snap.vercel.app`.
Use only this production alias in clients: the secondary
`trackfix-road-snap-rl-yavin.vercel.app` and per-deployment `*.vercel.app`
hosts are covered by Vercel Deployment Protection (SSO redirect). To publish
a new build, redeploy the files listed in `api/`, `lib/`, root modules and
`public/`, or connect the GitHub repository in the Vercel dashboard.

Configuration:

- The Valhalla request timeout is 10 s with 2 attempts; network, rate-limit
  and timeout errors are service-wide and fail fast (504) without splitting the
  chunk into many slow retries.
- `docs/js/road-snap-config.js` → `ROAD_SNAP_DEFAULTS.proxyUrl` is set to
  `https://trackfix-road-snap.vercel.app/snap`.
- `app/src/main/res/values/strings.xml` → `road_snap_endpoint` is set to
  `https://trackfix-road-snap.vercel.app/road-snap`.
- Optional server env var `VALHALLA_URL` overrides the Valhalla target.
