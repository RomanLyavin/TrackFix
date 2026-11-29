import test from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import worker from '../index.js';

function makeRequest(files) {
  const form = new FormData();
  form.append('comment', 'Track starts at the wrong place');
  form.append('email', 'runner@example.com');
  form.append('client', 'web');
  form.append('version', '1.8.0');
  form.append('mode', 'fix');
  form.append('settings', JSON.stringify({ followReference: true }));
  files.forEach(([bytes, name]) => form.append('files', new File([bytes], name)));
  return new Request('https://worker.test/', { method: 'POST', body: form });
}

function envWithKey() {
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  return {
    GITHUB_APP_ID: '123456',
    GITHUB_INSTALLATION_ID: '777',
    GITHUB_PRIVATE_KEY: privateKey.export({ type: 'pkcs8', format: 'pem' })
  };
}

function response(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' }
  });
}

test('worker creates an issue, commits attachments and links them in the issue', async () => {
  const originalFetch = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, init = {}) => {
    const path = new URL(String(url)).pathname;
    const method = init.method || 'GET';
    const body = typeof init.body === 'string' ? JSON.parse(init.body) : null;
    calls.push(`${method} ${path}`);
    if (path === '/app/installations/777/access_tokens') return response({ token: 'installation' });
    if (path === '/repos/RomanLyavin/TrackFix/issues' && method === 'POST') {
      return response({ number: 42, html_url: 'https://github.com/RomanLyavin/TrackFix/issues/42' }, 201);
    }
    if (path === '/repos/RomanLyavin/TrackFix/git/ref/heads/bug-reports') {
      return response({ object: { sha: 'base-commit' } });
    }
    if (path === '/repos/RomanLyavin/TrackFix/git/commits/base-commit') {
      return response({ tree: { sha: 'base-tree' } });
    }
    if (path === '/repos/RomanLyavin/TrackFix/git/blobs') return response({ sha: 'blob-1' });
    if (path === '/repos/RomanLyavin/TrackFix/git/trees') return response({ sha: 'new-tree' });
    if (path === '/repos/RomanLyavin/TrackFix/git/commits' && method === 'POST') {
      return response({ sha: 'new-commit' }, 201);
    }
    if (path === '/repos/RomanLyavin/TrackFix/git/refs/heads/bug-reports') return response({});
    if (path === '/repos/RomanLyavin/TrackFix/issues/42' && method === 'PATCH') {
      return response({ number: 42 });
    }
    throw new Error(`Unexpected fetch: ${method} ${path}`);
  };

  try {
    const result = await worker.fetch(makeRequest([[new Uint8Array([1, 2, 3]), 'track.fit']]), envWithKey());
    const payload = await result.json();
    assert.equal(result.status, 201, JSON.stringify({ payload, calls }));
    assert.equal(payload.issueNumber, 42);
    assert.equal(payload.issueUrl, 'https://github.com/RomanLyavin/TrackFix/issues/42');
    assert.ok(calls.includes('POST /repos/RomanLyavin/TrackFix/git/trees'));
    assert.ok(calls.includes('PATCH /repos/RomanLyavin/TrackFix/git/refs/heads/bug-reports'));
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('worker rejects a non-track attachment before calling GitHub', async () => {
  const originalFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async () => {
    calls += 1;
    throw new Error('GitHub must not be called');
  };
  try {
    const result = await worker.fetch(makeRequest([[new Uint8Array([1]), 'notes.txt']]), envWithKey());
    const payload = await result.json();
    assert.equal(result.status, 400);
    assert.equal(payload.ok, false);
    assert.equal(calls, 0);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('worker requires POST for the report endpoint', async () => {
  const result = await worker.fetch(new Request('https://worker.test/'), {});
  assert.equal(result.status, 405);
  assert.equal(result.headers.get('Access-Control-Allow-Origin'), '*');
});

test('worker exposes configuration errors instead of a generic message', async () => {
  const originalError = console.error;
  console.error = () => {};
  try {
    const env = {
      ...envWithKey(),
      GITHUB_PRIVATE_KEY: '-----BEGIN RSA PRIVATE KEY-----\ninvalid'
    };
    const result = await worker.fetch(
      makeRequest([[new Uint8Array([1]), 'track.fit']]),
      env
    );
    const payload = await result.json();
    assert.equal(result.status, 500);
    assert.match(payload.error, /PKCS8/);
  } finally {
    console.error = originalError;
  }
});

test('worker reports which GitHub call failed', async () => {
  const originalFetch = globalThis.fetch;
  const originalError = console.error;
  console.error = () => {};
  globalThis.fetch = async (url) => {
    const path = new URL(String(url)).pathname;
    if (path === '/app/installations/777/access_tokens') {
      return response({ message: 'bad jwt' }, 401);
    }
    throw new Error(`Unexpected fetch: ${path}`);
  };
  try {
    const result = await worker.fetch(
      makeRequest([[new Uint8Array([1]), 'track.fit']]),
      envWithKey()
    );
    const payload = await result.json();
    assert.equal(result.status, 502);
    assert.match(payload.error, /\/app\/installations\/777\/access_tokens/);
    assert.match(payload.error, /GITHUB_APP_ID/);
  } finally {
    globalThis.fetch = originalFetch;
    console.error = originalError;
  }
});
