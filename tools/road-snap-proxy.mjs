// Local development proxy for OSM road snapping.
//
// Why: the public FOSSGIS Valhalla endpoint accepts HTTP/1.1 requests with a
// fresh connection but hangs on browser/Node HTTP/2 keep-alive requests.  A
// proxy is the only reliable way to use it from a browser: the browser talks
// to this proxy over HTTP/1.1 localhost, and the proxy opens a fresh HTTP/1.1
// connection to Valhalla for every request (`Connection: close`).
//
// Usage:
//   node tools/road-snap-proxy.mjs [--port 8124] [--target <url>]
//
// Then open the web app with ?snapProxy=http://localhost:8124/snap or set
// localStorage 'trackfix-road-snap-proxy' to that URL.
//
// This is a development tool.  For a deployed site, run the same forwarding
// logic on an HTTPS endpoint (VPS/Node) and set ROAD_SNAP_DEFAULTS.proxyUrl.

import http from 'node:http';
import { createNodeFetch } from './node-fetch.mjs';

function arg(name, fallback) {
  const index = process.argv.indexOf(`--${name}`);
  if (index < 0) return fallback;
  const value = process.argv[index + 1];
  return value && !value.startsWith('--') ? value : true;
}

const port = Math.max(1, Number(arg('port', process.env.PORT || 8124)) || 8124);
const target = String(arg('target', process.env.VALHALLA_URL || 'https://valhalla1.openstreetmap.de/trace_attributes'));
const maxBodyBytes = 1024 * 1024;
const upstreamTimeoutMs = 25000;
const fetchUpstream = createNodeFetch();

function cors(res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'POST, GET, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  res.setHeader('Access-Control-Max-Age', '86400');
}

function sendJson(res, status, body) {
  const text = JSON.stringify(body);
  cors(res);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(text),
    'Cache-Control': 'no-store'
  });
  res.end(text);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > maxBodyBytes) {
        reject(new Error('request body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

const server = http.createServer(async (req, res) => {
  const started = Date.now();
  if (req.method === 'OPTIONS') {
    cors(res);
    res.writeHead(204);
    res.end();
    return;
  }
  if (req.method === 'GET' && (req.url === '/health' || req.url === '/')) {
    sendJson(res, 200, { ok: true, target });
    return;
  }
  if (req.method !== 'POST' || !req.url.startsWith('/snap')) {
    sendJson(res, 404, { error: 'Use POST /snap' });
    return;
  }
  try {
    const body = await readBody(req);
    if (body.length === 0) {
      sendJson(res, 400, { error: 'empty request body' });
      return;
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new Error('upstream timeout')), upstreamTimeoutMs);
    let upstream;
    try {
      upstream = await fetchUpstream(target, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Accept': 'application/json' },
        body,
        signal: controller.signal
      });
    } finally {
      clearTimeout(timer);
    }
    const text = await upstream.text();
    cors(res);
    res.writeHead(upstream.status, {
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Length': Buffer.byteLength(text),
      'Cache-Control': 'no-store'
    });
    res.end(text);
    console.log(`${new Date().toISOString()} POST /snap ${body.length} -> ${upstream.status} ${Date.now() - started} ms`);
  } catch (error) {
    const status = error && error.message === 'request body too large' ? 413 : 502;
    sendJson(res, status, { error: error && error.message ? error.message : 'proxy error' });
    console.log(`${new Date().toISOString()} POST /snap -> ${status} ${Date.now() - started} ms ${error && error.message}`);
  }
});

server.listen(port, '127.0.0.1', () => {
  console.log(`road-snap proxy: http://127.0.0.1:${port}/snap -> ${target}`);
});
