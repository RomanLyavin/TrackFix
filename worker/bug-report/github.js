import { HttpError, safeFileName } from './validation.js';

function bytesToBase64(bytes) {
  const chunkSize = 0x8000;
  let binary = '';
  for (let index = 0; index < bytes.length; index += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(index, index + chunkSize));
  }
  return btoa(binary);
}

function bytesToBase64Url(bytes) {
  return bytesToBase64(bytes)
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
}

function base64UrlEncode(input) {
  return bytesToBase64Url(new TextEncoder().encode(input));
}

function privateKeyDer(env) {
  let pem = String(env.GITHUB_PRIVATE_KEY || '').replace(/\\n/g, '\n').trim();
  // A value copied from .dev.vars often keeps its surrounding quotes.
  if ((pem.startsWith('"') && pem.endsWith('"')) || (pem.startsWith("'") && pem.endsWith("'"))) {
    pem = pem.slice(1, -1).trim();
  }
  if (!pem.includes('BEGIN PRIVATE KEY')) {
    throw new HttpError(500, 'GITHUB_PRIVATE_KEY must be an unencrypted PKCS8 PEM');
  }
  const base64 = pem
    .replace(/-----BEGIN PRIVATE KEY-----/g, '')
    .replace(/-----END PRIVATE KEY-----/g, '')
    .replace(/\s/g, '');
  const binary = atob(base64);
  return Uint8Array.from(binary, (char) => char.charCodeAt(0));
}

async function privateKeyFingerprint(env) {
  const digest = await crypto.subtle.digest('SHA-256', privateKeyDer(env));
  return Array.from(new Uint8Array(digest))
    .slice(0, 8)
    .map((byte) => byte.toString(16).padStart(2, '0'))
    .join('');
}

function base64UrlToBytes(value) {
  const padded = String(value).replace(/-/g, '+').replace(/_/g, '/') +
    '='.repeat((4 - (String(value).length % 4)) % 4);
  const binary = atob(padded);
  return Uint8Array.from(binary, (char) => char.charCodeAt(0));
}

function concatBytes(...arrays) {
  const total = arrays.reduce((sum, array) => sum + array.length, 0);
  const output = new Uint8Array(total);
  let offset = 0;
  arrays.forEach((array) => {
    output.set(array, offset);
    offset += array.length;
  });
  return output;
}

function derLength(length) {
  if (length < 128) return Uint8Array.of(length);
  const bytes = [];
  let value = length;
  while (value > 0) {
    bytes.unshift(value & 0xff);
    value = Math.floor(value / 256);
  }
  return Uint8Array.of(0x80 | bytes.length, ...bytes);
}

function derTlv(tag, content) {
  const length = derLength(content.length);
  const output = new Uint8Array(1 + length.length + content.length);
  output[0] = tag;
  output.set(length, 1);
  output.set(content, 1 + length.length);
  return output;
}

function derInteger(bytes) {
  let start = 0;
  while (start < bytes.length - 1 && bytes[start] === 0) start += 1;
  let value = bytes.slice(start);
  if (value[0] & 0x80) value = concatBytes(Uint8Array.of(0), value);
  return derTlv(0x02, value);
}

export async function publicKeyFingerprintBase64(env) {
  const key = await crypto.subtle.importKey(
    'pkcs8',
    privateKeyDer(env),
    { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
    true,
    ['sign']
  );
  const jwk = await crypto.subtle.exportKey('jwk', key);
  const rsaPublicKey = derTlv(0x30, concatBytes(
    derInteger(base64UrlToBytes(jwk.n)),
    derInteger(base64UrlToBytes(jwk.e))
  ));
  const bitString = derTlv(0x03, concatBytes(Uint8Array.of(0), rsaPublicKey));
  const algorithm = derTlv(0x30, concatBytes(
    Uint8Array.from([0x06, 0x09, 0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01, 0x01]),
    Uint8Array.from([0x05, 0x00])
  ));
  const spki = derTlv(0x30, concatBytes(algorithm, bitString));
  const digest = await crypto.subtle.digest('SHA-256', spki);
  return bytesToBase64(new Uint8Array(digest));
}

function jwtIssuer(env) {
  return String(env.GITHUB_CLIENT_ID || env.GITHUB_APP_ID || '').trim();
}

export async function appJwt(env, nowMs = Date.now()) {
  // GitHub recommends using the App's client ID as the JWT issuer.
  // Keep GITHUB_APP_ID as a fallback for older configurations.
  const issuer = jwtIssuer(env);
  if (!issuer) {
    throw new HttpError(500, 'GITHUB_CLIENT_ID or GITHUB_APP_ID is not configured');
  }
  const key = await crypto.subtle.importKey(
    'pkcs8',
    privateKeyDer(env),
    { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const seconds = Math.floor(nowMs / 1000);
  const header = base64UrlEncode(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const payload = base64UrlEncode(JSON.stringify({
    iat: seconds - 60,
    exp: seconds + 600,
    iss: issuer
  }));
  const unsigned = `${header}.${payload}`;
  const signature = await crypto.subtle.sign(
    'RSASSA-PKCS1-v1_5',
    key,
    new TextEncoder().encode(unsigned)
  );
  return `${unsigned}.${bytesToBase64Url(new Uint8Array(signature))}`;
}

async function github(path, token, init = {}, allowNotFound = false) {
  const headers = new Headers(init.headers || {});
  headers.set('Accept', 'application/vnd.github+json');
  headers.set('X-GitHub-Api-Version', '2022-11-28');
  headers.set('User-Agent', 'TrackFix-Bug-Report');
  if (token) headers.set('Authorization', `Bearer ${token}`);
  const options = { ...init, headers };
  if (init.body && typeof init.body === 'object' && !(init.body instanceof FormData)) {
    headers.set('Content-Type', 'application/json');
    options.body = JSON.stringify(init.body);
  }
  const response = await fetch(`https://api.github.com${path}`, options);
  if (allowNotFound && response.status === 404) return null;
  if (!response.ok) {
    const detail = (await response.text()).slice(0, 300);
    const hint = response.status === 401
      ? ' Check GITHUB_APP_ID and that GITHUB_PRIVATE_KEY belongs to the same GitHub App.'
      : '';
    throw new HttpError(502, `GitHub API ${response.status} at ${path}${hint}: ${detail}`);
  }
  return response.json();
}

export async function installationToken(env) {
  try {
    const jwt = await appJwt(env);
    let id = String(env.GITHUB_INSTALLATION_ID || '').trim();
    if (!id) {
      const installations = await github('/app/installations', jwt);
      if (!Array.isArray(installations) || installations.length !== 1) {
        throw new HttpError(500, 'Set GITHUB_INSTALLATION_ID when several installations exist');
      }
      id = String(installations[0].id);
    }
    const data = await github(
      `/app/installations/${encodeURIComponent(id)}/access_tokens`,
      jwt,
      { method: 'POST', body: {} }
    );
    return data.token;
  } catch (error) {
    if (error instanceof HttpError && /401/.test(error.message)) {
      const appId = String(env.GITHUB_APP_ID || '');
      const derPrefix = await privateKeyFingerprint(env).catch(() => 'unavailable');
      const publicFingerprint = await publicKeyFingerprintBase64(env).catch(() => 'unavailable');
      throw new HttpError(
        502,
        `${error.message} JWT issuer="${jwtIssuer(env)}", App ID="${appId}", key SHA-256 prefix=${derPrefix}, key SHA256="${publicFingerprint}"`
      );
    }
    throw error;
  }
}

function repository(env) {
  const owner = String(env.GITHUB_OWNER || 'RomanLyavin');
  const repo = String(env.GITHUB_REPO || 'TrackFix');
  return {
    owner,
    repo,
    branch: String(env.BUG_REPORT_BRANCH || 'bug-reports'),
    path: `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`
  };
}

async function ensureBranch(token, env, meta) {
  let ref = await github(
    `${meta.path}/git/ref/heads/${encodeURIComponent(meta.branch)}`,
    token,
    {},
    true
  );
  if (!ref) {
    const info = await github(meta.path, token);
    const defaultRef = await github(
      `${meta.path}/git/ref/heads/${encodeURIComponent(info.default_branch)}`,
      token
    );
    ref = await github(`${meta.path}/git/refs`, token, {
      method: 'POST',
      body: { ref: `refs/heads/${meta.branch}`, sha: defaultRef.object.sha }
    });
  }
  const commit = await github(`${meta.path}/git/commits/${ref.object.sha}`, token);
  return { branchSha: ref.object.sha, treeSha: commit.tree.sha, branch: meta.branch };
}

function fileUrl(meta, branch, path) {
  const encoded = path.split('/').map(encodeURIComponent).join('/');
  return `https://github.com/${meta.owner}/${meta.repo}/blob/${encodeURIComponent(branch)}/${encoded}`;
}

export async function createIssue(token, env, title, body) {
  const meta = repository(env);
  const issue = await github(`${meta.path}/issues`, token, {
    method: 'POST',
    body: { title, body }
  });
  return { number: issue.number, html_url: issue.html_url };
}

export async function updateIssueBody(token, env, number, body) {
  const meta = repository(env);
  await github(`${meta.path}/issues/${number}`, token, {
    method: 'PATCH',
    body: { body }
  });
}

export async function commitAttachments(token, env, issueNumber, files) {
  const meta = repository(env);
  const base = await ensureBranch(token, env, meta);
  const tree = [];
  const links = [];
  for (let index = 0; index < files.length; index += 1) {
    const file = files[index];
    const path = `reports/${issueNumber}/${safeFileName(file.name, index)}`;
    const blob = await github(`${meta.path}/git/blobs`, token, {
      method: 'POST',
      body: { content: bytesToBase64(file.bytes), encoding: 'base64' }
    });
    tree.push({ path, mode: '100644', type: 'blob', sha: blob.sha });
    links.push({ url: fileUrl(meta, base.branch, path), bytes: file.bytes.byteLength });
  }
  const createdTree = await github(`${meta.path}/git/trees`, token, {
    method: 'POST',
    body: { base_tree: base.treeSha, tree }
  });
  const commit = await github(`${meta.path}/git/commits`, token, {
    method: 'POST',
    body: {
      message: `Bug report #${issueNumber}: attachments`,
      tree: createdTree.sha,
      parents: [base.branchSha]
    }
  });
  await github(`${meta.path}/git/refs/heads/${encodeURIComponent(base.branch)}`, token, {
    method: 'PATCH',
    body: { sha: commit.sha, force: false }
  });
  return links;
}
