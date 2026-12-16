// Configuration for OSM road snapping (web).
// Kept in one place so the endpoint can be switched (e.g. to a Cloudflare Worker /snap proxy)
// without touching Android or the snapping logic.

export const ROAD_SNAP_DEFAULTS = {
  // Primary: Valhalla map matching on FOSSGIS (CORS enabled).
  // The public server accepts at most ~200 trace points per request.
  service: 'valhalla',
  serviceUrl: 'https://valhalla1.openstreetmap.de/trace_attributes',
  // HTTPS proxy to Valhalla (Vercel Function `/snap`) used by default.
  // The public FOSSGIS HTTP/2 endpoint hangs on repeated trace_attributes
  // requests; the server forwards them over fresh HTTP/1.1 connections.
  // Empty means direct requests from the browser.
  proxyUrl: 'https://trackfix-road-snap.vercel.app/snap',
  // Alternative: OSRM FOSSGIS foot match (fast per request, but strict 10-coord limit).
  fallbackServiceUrl: 'https://routing.openstreetmap.de/routed-foot/match/v1/driving',

  timeoutMs: 15000,
  // Fair use: no more than 1 request per second to FOSSGIS.
  minRequestIntervalMs: 1500,
  // Valhalla map_snap on public FOSSGIS hangs on requests above ~200 points.
  maxShapePoints: 200,
  chunkOverlap: 5,

  // The whole trace is simplified before sending: the road shape (not the
  // trace) becomes the reference, so 1.5 m is enough to keep the route.
  simplifyToleranceMeters: 1.5,
  maxTracePoints: 1200,

  defaultMaxDeviationMeters: 10,
  profile: 'auto'
};

export const ROAD_SNAP_ATTRIBUTION = {
  text: '(c) OpenStreetMap contributors (ODbL)',
  osmUrl: 'https://www.openstreetmap.org/copyright',
  fixTheMapUrl: 'https://www.openstreetmap.org/fixthemap',
  contactEmail: 'lyrv@t-inform.ru'
};
