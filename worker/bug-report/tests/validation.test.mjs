import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, verify } from 'node:crypto';
import { appJwt, publicKeyFingerprintBase64 } from '../github.js';
import {
  HttpError,
  MAX_TOTAL_BYTES,
  buildIssueBody,
  issueTitle,
  parseBugReportRequest,
  safeFileName,
  validateReport
} from '../validation.js';
import { ISSUE_TEXTS } from '../texts.js';

function report(overrides = {}) {
  return {
    comment: 'Repeatable bug description',
    email: 'user@example.com',
    client: 'web',
    version: '1.8.0',
    mode: 'fix',
    settings: { followReference: true },
    files: [{ name: 'track.fit', bytes: new Uint8Array([1, 2, 3]) }],
    ...overrides
  };
}

test('generated issue labels contain only allowed characters', () => {
  for (const [key, value] of Object.entries(ISSUE_TEXTS)) {
    for (const char of value) {
      const code = char.codePointAt(0);
      const allowed = code === 0x20 || code === 0x2c || code === 0x2d || code === 0x2e ||
        code === 0x3a || code === 0x5f ||
        (code >= 0x30 && code <= 0x39) ||
        (code >= 0x41 && code <= 0x5a) || (code >= 0x61 && code <= 0x7a) ||
        (code >= 0x0400 && code <= 0x04ff);
      assert.ok(allowed, `${key}: unexpected code point 0x${code.toString(16)}`);
    }
  }
});

test('valid report passes validation and includes reply email in the issue body', () => {
  validateReport(report());
  const body = buildIssueBody(report(), [
    { url: 'https://github.com/RomanLyavin/TrackFix/blob/bug-reports/reports/1/01-track.fit', bytes: 3 }
  ]);
  assert.ok(body.includes('user@example.com'));
  assert.ok(body.includes('Repeatable bug description'));
  assert.ok(body.includes('01-track.fit'));
  assert.ok(body.includes(ISSUE_TEXTS.fileStorage));
  assert.ok(issueTitle(report()).startsWith(ISSUE_TEXTS.title));
});

test('wrong extension, missing email and oversized attachments are rejected', () => {
  assert.throws(
    () => validateReport(report({ files: [{ name: 'notes.txt', bytes: new Uint8Array(1) }] })),
    (error) => error instanceof HttpError && error.status === 400
  );
  assert.throws(
    () => validateReport(report({ email: 'not-an-email' })),
    (error) => error instanceof HttpError && error.status === 400
  );
  assert.throws(
    () => validateReport(report({
      files: [{ name: 'big.gpx', bytes: { byteLength: MAX_TOTAL_BYTES + 1 } }]
    })),
    (error) => error instanceof HttpError && error.status === 413
  );
});

test('file names are sanitized before being committed', () => {
  assert.equal(safeFileName('C:\\fake\\track.fit', 0), '01-track.fit');
  assert.equal(safeFileName('../bad name.gpx', 9), '10-bad_name.gpx');
});

test('request parser accepts a real multipart FormData body', async () => {
  const form = new FormData();
  form.append('comment', 'Bug details');
  form.append('email', 'runner@example.com');
  form.append('client', 'web');
  form.append('version', '1.8.0');
  form.append('mode', 'fix');
  form.append('settings', JSON.stringify({ followReference: true }));
  form.append('files', new File([new Uint8Array([1, 2])], 'a.gpx'));
  const request = new Request('https://example.test/', { method: 'POST', body: form });
  const parsed = await parseBugReportRequest(request);
  assert.equal(parsed.comment, 'Bug details');
  assert.equal(parsed.email, 'runner@example.com');
  assert.equal(parsed.files.length, 1);
  assert.equal(parsed.files[0].name, 'a.gpx');
  assert.equal(parsed.files[0].bytes.byteLength, 2);
});

test('app JWT is RS256 and uses the configured App ID', async () => {
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const pem = privateKey.export({ type: 'pkcs8', format: 'pem' });
  const jwt = await appJwt(
    { GITHUB_APP_ID: '123456', GITHUB_PRIVATE_KEY: pem },
    Date.UTC(2026, 10, 29, 12, 0, 0)
  );
  const parts = jwt.split('.');
  assert.equal(parts.length, 3);
  const header = JSON.parse(Buffer.from(parts[0], 'base64url').toString());
  const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString());
  assert.equal(header.alg, 'RS256');
  assert.equal(payload.iss, '123456');
  assert.ok(payload.exp > payload.iat);
});

test('JWT signature verifies with the matching public key', async () => {
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const pem = privateKey.export({ type: 'pkcs8', format: 'pem' });
  const jwt = await appJwt(
    { GITHUB_APP_ID: '123456', GITHUB_PRIVATE_KEY: pem },
    Date.UTC(2026, 10, 29, 12, 0, 0)
  );
  const [header, payload, signature] = jwt.split('.');
  const valid = verify(
    'RSA-SHA256',
    Buffer.from(`${header}.${payload}`),
    publicKey,
    Buffer.from(signature, 'base64url')
  );
  assert.equal(valid, true);
});

test('app JWT accepts a quoted one-line private key secret', async () => {
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const pem = privateKey.export({ type: 'pkcs8', format: 'pem' });
  const oneLine = `"${pem.replace(/\r?\n/g, '\\n')}"`;
  const jwt = await appJwt(
    { GITHUB_APP_ID: '123456', GITHUB_PRIVATE_KEY: oneLine },
    Date.UTC(2026, 10, 29, 12, 0, 0)
  );
  assert.equal(jwt.split('.').length, 3);
});

test('JWT issuer prefers the GitHub App client ID', async () => {
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const pem = privateKey.export({ type: 'pkcs8', format: 'pem' });
  const jwt = await appJwt(
    {
      GITHUB_CLIENT_ID: 'Iv1.abc123',
      GITHUB_APP_ID: '123456',
      GITHUB_PRIVATE_KEY: pem
    },
    Date.UTC(2026, 10, 29, 12, 0, 0)
  );
  const payload = JSON.parse(Buffer.from(jwt.split('.')[1], 'base64url').toString());
  assert.equal(payload.iss, 'Iv1.abc123');
});

test('public key fingerprint matches the SPKI SHA-256 shown by GitHub', async () => {
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const pem = privateKey.export({ type: 'pkcs8', format: 'pem' });
  const expected = createHash('sha256')
    .update(publicKey.export({ type: 'spki', format: 'der' }))
    .digest('base64');
  const actual = await publicKeyFingerprintBase64({ GITHUB_PRIVATE_KEY: pem });
  assert.equal(actual, expected);
});
