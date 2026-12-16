// Fresh-connection HTTP/1.1 transport for Node runtimes (Vercel, local server).
//
// The public FOSSGIS Valhalla/OSRM hosts close keep-alive sockets and can hang
// on HTTP/2 or reused connections. Opening a new HTTP/1.1 connection per
// request (Connection: close, agent: false) is stable there. The returned
// function implements the subset of the fetch API used by the road-snap
// worker: status/ok/headers.get()/text()/json() and AbortSignal cancellation.

import http from 'node:http';
import https from 'node:https';

function abortError() {
  const error = new Error('The operation was aborted');
  error.name = 'AbortError';
  return error;
}

function makeResponse(statusCode, statusMessage, rawHeaders, text) {
  const headerMap = new Map();
  for (let i = 0; i + 1 < rawHeaders.length; i += 2) {
    const name = String(rawHeaders[i]).toLowerCase();
    const value = String(rawHeaders[i + 1]);
    headerMap.set(name, headerMap.has(name) ? `${headerMap.get(name)}, ${value}` : value);
  }
  return {
    ok: statusCode >= 200 && statusCode < 300,
    status: statusCode,
    statusText: statusMessage || '',
    headers: {
      get(name) {
        const value = headerMap.get(String(name).toLowerCase());
        return value === undefined ? null : value;
      }
    },
    async text() {
      return text;
    },
    async json() {
      return JSON.parse(text);
    }
  };
}

export function createFreshFetch() {
  return function freshFetch(url, init = {}) {
    return new Promise((resolve, reject) => {
      const target = new URL(String(url));
      const transport = target.protocol === 'http:' ? http : https;
      const headers = { ...(init.headers || {}) };
      headers.Connection = 'close';
      if (!headers['User-Agent'] && !headers['user-agent']) {
        headers['User-Agent'] = 'TrackFix-RoadSnap/1.0 (https://github.com/RomanLyavin/TrackFix)';
      }
      const body = init.body;
      if (body != null) {
        const buffer = Buffer.isBuffer(body)
          ? body
          : body instanceof Uint8Array
            ? Buffer.from(body)
            : Buffer.from(String(body), 'utf8');
        headers['Content-Length'] = buffer.length;
        init = { ...init, body: buffer };
      }
      let settled = false;
      let request = null;
      let abortListener = null;
      const cleanup = () => {
        if (abortListener && init.signal) {
          init.signal.removeEventListener('abort', abortListener);
        }
      };
      const finish = (fn, value) => {
        if (settled) return;
        settled = true;
        cleanup();
        fn(value);
      };

      if (init.signal && init.signal.aborted) {
        reject(abortError());
        return;
      }

      request = transport.request(target, {
        method: init.method || 'GET',
        headers,
        agent: false
      }, (response) => {
        const chunks = [];
        response.on('data', (chunk) => chunks.push(chunk));
        response.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          finish(resolve, makeResponse(
            response.statusCode || 0,
            response.statusMessage,
            response.rawHeaders || [],
            text
          ));
        });
        response.on('error', (error) => finish(reject, error));
      });

      request.on('error', (error) => {
        if (init.signal && init.signal.aborted) finish(reject, abortError());
        else finish(reject, new TypeError(error && error.message ? error.message : 'fetch failed'));
      });

      if (init.signal) {
        abortListener = () => {
          if (request) request.destroy();
          finish(reject, abortError());
        };
        init.signal.addEventListener('abort', abortListener, { once: true });
      }

      request.end(init.body == null ? undefined : init.body);
    });
  };
}
