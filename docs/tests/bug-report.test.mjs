import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { BUG_REPORT_ENDPOINT } from '../js/bug-report-config.js';
import {
  buildBugReportForm,
  isValidEmail,
  MAX_BUG_REPORT_BYTES,
  submitBugReport,
  validateBugReportFiles
} from '../js/bug-report.js';
import { BUG_REPORT_TEXTS } from '../js/bug-report-texts.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..', '..');
const readText = (relative) => fs.readFileSync(path.join(root, relative), 'utf8');

// Expected values from the user's request, written as code points only.
const expectedButton = '\u043f\u043e\u0434\u0435\u043b\u0438\u0442\u044c\u0441\u044f \u0431\u0430\u0433\u043e\u043c';
const expectedHint = '\u0443\u043a\u0430\u0436\u0438\u0442\u0435 \u043f\u0440\u0438\u043c\u0435\u0440\u044b \u0444\u0430\u0439\u043b\u043e\u0432 \u0441 \u043e\u0448\u0438\u0431\u043a\u043e\u0439, \u0434\u043e\u0431\u0430\u0432\u044c\u0442\u0435 \u043f\u043e\u0434\u0440\u043e\u0431\u043d\u043e\u0441\u0442\u0438 - \u043a\u0430\u043a\u043e\u0439 \u0440\u0435\u0436\u0438\u043c \u0438\u0441\u043f\u043e\u043b\u044c\u0437\u043e\u0432\u0430\u043b\u0438, \u043a\u0430\u043a\u0438\u0435 \u0433\u0430\u043b\u043e\u0447\u043a\u0438';
const expectedSend = '\u043e\u0442\u043f\u0440\u0430\u0432\u0438\u0442\u044c';

assert.equal(BUG_REPORT_TEXTS.button, expectedButton);
assert.equal(BUG_REPORT_TEXTS.hint, expectedHint);
assert.equal(BUG_REPORT_TEXTS.send, expectedSend);

for (const text of [expectedButton, expectedHint, expectedSend]) {
  for (const char of text) {
    const code = char.codePointAt(0);
    assert.ok(
      code === 0x20 || code === 0x2c || code === 0x2d ||
      (code >= 0x0400 && code <= 0x04ff),
      `Unexpected code point in exact UI text: 0x${code.toString(16)}`
    );
  }
}

const html = readText('docs/index.html');
const appJs = readText('docs/app.js');
const css = readText('docs/styles.css');
assert.ok(html.includes('id="bug-report-dialog"'));
assert.ok(html.includes('id="bug-report-files" multiple accept=".gpx,.fit"'));
assert.ok(html.includes('id="bug-report-comment"'));
assert.ok(html.includes('id="bug-report-email"'));
assert.ok(html.includes('id="bug-report-send"'));
assert.ok(html.includes('data-bug-report-text="button"'));
assert.ok(html.includes('data-bug-report-text="hint"'));
assert.ok(html.includes('data-bug-report-text="send"'));
assert.ok(appJs.includes('bindBugReport()'));
assert.ok(css.includes('#bug-report-dialog'));
assert.match(BUG_REPORT_ENDPOINT, /^https:\/\//);

const goodFiles = [
  { name: 'ride.gpx', size: 1024 },
  { name: 'watch.fit', size: 2048 }
];
assert.deepEqual(validateBugReportFiles(goodFiles), { ok: true, files: goodFiles });
assert.equal(validateBugReportFiles([]).message, BUG_REPORT_TEXTS.needFiles);
assert.equal(
  validateBugReportFiles([{ name: 'notes.txt', size: 10 }]).message,
  BUG_REPORT_TEXTS.wrongExtension
);
assert.equal(
  validateBugReportFiles([{ name: 'big.fit', size: MAX_BUG_REPORT_BYTES + 1 }]).message,
  BUG_REPORT_TEXTS.tooLarge
);
assert.ok(isValidEmail('runner@example.com'));
assert.equal(isValidEmail('runner.example.com'), false);

const form = buildBugReportForm({
  files: goodFiles.map((file) => new File([new Uint8Array([1, 2])], file.name)),
  comment: '  Bug details  ',
  email: ' runner@example.com ',
  meta: { client: 'web', version: '1.8.0', mode: 'fix', settings: { followReference: true } }
});
const entries = Array.from(form.entries());
assert.equal(entries.find(([key]) => key === 'comment')[1], 'Bug details');
assert.equal(entries.find(([key]) => key === 'email')[1], 'runner@example.com');
assert.equal(entries.find(([key]) => key === 'mode')[1], 'fix');
assert.equal(entries.filter(([key]) => key === 'files').length, 2);

const originalFetch = globalThis.fetch;
let capturedRequest = null;
globalThis.fetch = async (url, init) => {
  capturedRequest = { url, init };
  return new Response(JSON.stringify({
    ok: true,
    issueNumber: 42,
    issueUrl: 'https://github.com/RomanLyavin/TrackFix/issues/42'
  }), { status: 201 });
};
try {
  const result = await submitBugReport({
    files: goodFiles.map((file) => new File([new Uint8Array([1])], file.name)),
    comment: 'Bug details',
    email: 'runner@example.com',
    meta: { client: 'web', version: '1.8.0', mode: 'fix' }
  });
  assert.equal(result.issueNumber, 42);
  assert.equal(capturedRequest.url, BUG_REPORT_ENDPOINT);
  assert.equal(capturedRequest.init.method, 'POST');
} finally {
  globalThis.fetch = originalFetch;
}

console.log(`BUG_REPORT button="${expectedButton}" send="${expectedSend}"`);
console.log(`BUG_REPORT hint="${expectedHint}"`);
console.log(`BUG_REPORT endpoint="${BUG_REPORT_ENDPOINT}"`);
