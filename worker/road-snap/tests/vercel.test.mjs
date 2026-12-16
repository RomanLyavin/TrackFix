import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';

import { createFreshFetch } from '../fresh-fetch.js';
import { createHandler } from '../lib/vercel-adapter.js';

function listen(handler) {
  return new Promise((resolve) => {
    const server = http.createServer(handler);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      resolve({ server, url: `http://127.0.0.1:${address.port}` });
    });
  });
}

function close(server) {
  return new Promise((resolve) => server.close(() => resolve()));
}

function request(url, options = {}, body = null) {
  return new Promise((resolve, reject) => {
    const target = new URL(url);
    const req = http.request(target, {
      method: options.method || 'GET',
      headers: options.headers || {},
      agent: false
    }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => resolve({
        status: res.statusCode,
        headers: res.headers,
        text: Buffer.concat(chunks).toString('utf8')
      }));
    });
    req.on('error', reject);
    req.end(body);
  });
}

test('fresh-fetch posts with a fresh connection and exposes status, headers and text', async () => {
  let seen = null;
  let slowFinished = false;
  const { server, url } = await listen((req, res) => {
    if (req.url === '/slow') {
      const timer = setTimeout(() => {
        slowFinished = true;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end('{}');
      }, 500);
      res.on('close', () => clearTimeout(timer));
      return;
    }
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      seen = {
        method: req.method,
        headers: req.headers,
        body: Buffer.concat(chunks).toString('utf8')
      };
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: true, body: seen.body }));
    });
  });
  try {
    const freshFetch = createFreshFetch();
    const payload = JSON.stringify({ shape: [{ lat: 55.75, lon: 37.62 }] });
    const response = await freshFetch(`${url}/trace_attributes`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'User-Agent': 'TrackFix-Test' },
      body: payload
    });
    assert.equal(response.ok, true);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('content-type'), 'application/json; charset=utf-8');
    assert.equal(response.headers.get('Content-Type'), 'application/json; charset=utf-8');
    assert.deepEqual(JSON.parse(await response.text()), { ok: true, body: payload });
    assert.equal(seen.method, 'POST');
    assert.equal(seen.headers.connection, 'close');
    assert.equal(seen.headers['user-agent'], 'TrackFix-Test');
    assert.equal(seen.headers['content-length'], String(Buffer.byteLength(payload)));
    assert.equal(seen.body, payload);

    const bad = await freshFetch(`${url}/missing`, { method: 'GET' });
    assert.equal(bad.ok, true);
    const started = Date.now();
    const aborter = new AbortController();
    const pending = freshFetch(`${url}/slow`, { signal: aborter.signal });
    setTimeout(() => aborter.abort(), 40);
    await assert.rejects(pending, (error) => error.name === 'AbortError');
    assert.ok(Date.now() - started < 2000);
    assert.equal(slowFinished, false);
  } finally {
    await close(server);
  }
});

test('vercel adapter maps /road-snap to the worker request and response', async () => {
  let captured = null;
  const fakeWorker = {
    async fetch(request, env) {
      captured = {
        url: request.url,
        method: request.method,
        contentType: request.headers.get('content-type'),
        body: await request.text(),
        hasFreshFetch: typeof env.fetchImpl === 'function'
      };
      return new Response(JSON.stringify({ ok: true, version: '1.0.0' }), {
        status: 201,
        headers: {
          'Content-Type': 'application/json; charset=utf-8',
          'Access-Control-Allow-Origin': '*',
          'X-Test': 'yes'
        }
      });
    }
  };
  const handler = createHandler('/road-snap', {
    worker: fakeWorker,
    fetchImpl: () => Promise.reject(new Error('not called'))
  });
  const { server, url } = await listen((req, res) => handler(req, res));
  try {
    const body = JSON.stringify({ points: [{ lat: 55.75, lon: 37.62, timeMs: 1700000000000 }] });
    const response = await request(`${url}/api/road-snap`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': String(Buffer.byteLength(body))
      }
    }, body);
    assert.equal(response.status, 201);
    assert.equal(response.headers['access-control-allow-origin'], '*');
    assert.equal(response.headers['x-test'], 'yes');
    assert.deepEqual(JSON.parse(response.text), { ok: true, version: '1.0.0' });
    assert.equal(new URL(captured.url).pathname, '/road-snap');
    assert.match(captured.url, /^https:\/\//);
    assert.equal(captured.method, 'POST');
    assert.equal(captured.contentType, 'application/json');
    assert.equal(captured.body, body);
    assert.equal(captured.hasFreshFetch, true);
  } finally {
    await close(server);
  }
});

test('vercel adapter serves worker /health with GET', async () => {
  const handler = createHandler('/health', { fetchImpl: createFreshFetch() });
  const { server, url } = await listen((req, res) => handler(req, res));
  try {
    const response = await request(`${url}/health`);
    assert.equal(response.status, 200);
    assert.equal(response.headers['access-control-allow-origin'], '*');
    const payload = JSON.parse(response.text);
    assert.equal(payload.ok, true);
    assert.equal(payload.service, 'trackfix-road-snap');
    assert.deepEqual(payload.routes, ['/snap', '/road-snap']);
  } finally {
    await close(server);
  }
});
