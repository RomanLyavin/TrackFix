// Shared Node.js adapter that runs the Web-standard worker fetch handler as a
// Vercel Function (Node runtime).

import worker from '../index.js';
import { createFreshFetch } from '../fresh-fetch.js';

const defaultFreshFetch = createFreshFetch();

async function readBody(req) {
  // Do not touch req.body: on Vercel the Node runtime lazily parses JSON and
  // throws ApiError(400) when req.body is read for malformed JSON. The raw
  // stream is restored by Vercel, so reading it directly lets the worker
  // return its own structured invalid_json response.
  const chunks = [];
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return chunks.length ? Buffer.concat(chunks) : null;
}

/**
 * Build a Vercel Node.js function handler that dispatches every request to the
 * given route of the shared road-snap worker. The worker receives a fresh
 * Node HTTP/1.1 fetch implementation so repeated Valhalla calls never reuse a
 * stale keep-alive socket.
 */
export function createHandler(route, options = {}) {
  const workerImpl = options.worker || worker;
  const fetchImpl = options.fetchImpl || defaultFreshFetch;
  const env = { fetchImpl };
  if (process.env.VALHALLA_URL) env.VALHALLA_URL = process.env.VALHALLA_URL;

  return async function handler(req, res) {
    try {
      const host = String(
        (req.headers && (req.headers['x-forwarded-host'] || req.headers.host)) || 'localhost'
      );
      const proto = String((req.headers && req.headers['x-forwarded-proto']) || 'https');
      const headers = new Headers();
      for (const [name, raw] of Object.entries(req.headers || {})) {
        if (raw === undefined || raw === null) continue;
        const lower = name.toLowerCase();
        if (lower === 'host' || lower === 'connection' || lower === 'content-length' ||
            lower === 'transfer-encoding') {
          continue;
        }
        headers.set(lower, Array.isArray(raw) ? raw.join(', ') : String(raw));
      }
      const method = String(req.method || 'GET').toUpperCase();
      let body;
      if (method !== 'GET' && method !== 'HEAD' && method !== 'OPTIONS') {
        body = await readBody(req);
      }
      const request = new Request(new URL(route, `${proto}://${host}`), {
        method,
        headers,
        body
      });
      const response = await workerImpl.fetch(request, env);
      res.statusCode = response.status;
      response.headers.forEach((value, name) => {
        res.setHeader(name, value);
      });
      const buffer = Buffer.from(await response.arrayBuffer());
      res.end(buffer);
    } catch (error) {
      console.error('road-snap vercel adapter error:', error);
      if (!res.headersSent) {
        res.statusCode = 500;
        res.setHeader('Content-Type', 'application/json; charset=utf-8');
        res.setHeader('Cache-Control', 'no-store');
      }
      res.end(JSON.stringify({
        ok: false,
        error: { code: 'internal_error', message: 'Internal road-snap error.' }
      }));
    }
  };
}
