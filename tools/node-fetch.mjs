// Minimal Node fetch adapter for the road-snapping core.
//
// The public FOSSGIS servers close HTTP keep-alive connections after a couple
// of requests.  Node's built-in fetch may keep reusing such a closed socket and
// hang until the timeout.  This adapter opens a fresh connection per request
// (`Connection: close`, `agent: false`), which is what the browser HTTP stack
// effectively does when it sees the server close the connection.
//
// Node-only helper: browsers keep using the native fetch.

import http from 'node:http';
import https from 'node:https';

function abortError() {
  const error = new Error('The operation was aborted');
  error.name = 'AbortError';
  return error;
}

export function createNodeFetch() {
  return function nodeFetch(url, init = {}) {
    return new Promise((resolve, reject) => {
      const target = new URL(url);
      const transport = target.protocol === 'http:' ? http : https;
      const headers = { ...(init.headers || {}) };
      headers.Connection = 'close';
      if (!headers['User-Agent']) {
        headers['User-Agent'] = 'TrackFix/1.10.0 (+https://romanlyavin.github.io/TrackFix/)';
      }
      if (!headers.Accept) headers.Accept = 'application/json';
      const body = init.body;
      if (body != null) {
        headers['Content-Length'] = Buffer.byteLength(
          typeof body === 'string' ? body : Buffer.from(body)
        );
      }
      let settled = false;
      const finish = (fn, value) => {
        if (settled) return;
        settled = true;
        fn(value);
      };
      const request = transport.request(target, {
        method: init.method || 'GET',
        headers,
        agent: false
      }, (response) => {
        const chunks = [];
        response.on('data', (chunk) => chunks.push(chunk));
        response.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          finish(resolve, {
            ok: response.statusCode >= 200 && response.statusCode < 300,
            status: response.statusCode,
            statusText: response.statusMessage || '',
            async text() { return text; }
          });
        });
        response.on('error', (error) => finish(reject, error));
      });
      request.on('error', (error) => {
        if (init.signal && init.signal.aborted) finish(reject, abortError());
        else finish(reject, new TypeError(error && error.message ? error.message : 'fetch failed'));
      });
      if (init.signal) {
        if (init.signal.aborted) {
          request.destroy();
          finish(reject, abortError());
          return;
        }
        init.signal.addEventListener('abort', () => {
          request.destroy();
          finish(reject, abortError());
        }, { once: true });
      }
      request.end(body == null ? undefined : body);
    });
  };
}
