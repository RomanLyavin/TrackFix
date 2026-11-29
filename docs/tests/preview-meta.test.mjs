import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { installDomShim } from './dom-shim.mjs';
import { parseTrack } from '../js/core/fixengine.js';
import { previewInfoText } from '../js/preview-meta.js';

installDomShim();

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..', '..');
const readText = (relative) => fs.readFileSync(path.join(root, relative), 'utf8');
const readBytes = (relative) => fs.readFileSync(path.join(root, relative));

// Built from code points so no Latin look-alike letter can enter the label.
const fixedCaption = '\u0418\u0441\u043F\u0440\u0430\u0432\u043B\u0435\u043D\u043D\u044B\u0439 \u0442\u0440\u0435\u043A';
const mergedCaption = '\u041E\u0431\u0449\u0438\u0439 \u0442\u0440\u0435\u043A';
const separator = ' \u00B7 ';
const km = '\u043A\u043C';
const meter = '\u043C';

for (const label of [fixedCaption, mergedCaption]) {
  for (const codePoint of label) {
    const value = codePoint.codePointAt(0);
    assert.ok(
      value === 0x20 || (value >= 0x0400 && value <= 0x04FF),
      `Non-Cyrillic code point in label: ${value}`
    );
  }
}

const html = readText('docs/index.html');
const appJs = readText('docs/app.js');
const css = readText('docs/styles.css');
const oldCaption = readText('app/src/main/res/values/strings.xml')
  .match(/<string name="result_title">([^<]+)<\/string>/)[1];

assert.equal(html.split(fixedCaption).length - 1, 1);
assert.equal(html.split(mergedCaption).length - 1, 1);
assert.equal(html.split(oldCaption).length - 1, 0);
assert.ok(html.includes(`<span class="preview-caption">${mergedCaption}</span>`));
assert.equal((html.match(/data-preview="merge-preview"/g) || []).length, 1);
assert.ok(appJs.includes("showSinglePreview('merge-preview', after)"));
assert.ok((html.match(/class="preview-meta"/g) || []).length >= 6);
assert.ok(css.includes('.preview-meta'));

const sourcePoints = parseTrack(
  readBytes('app/src/test/resources/bug_20261128_source.fit'),
  'bug_20261128_source.fit'
).points;
const referencePoints = parseTrack(
  readBytes('app/src/test/resources/bug_20261128_reference.gpx'),
  'bug_20261128_reference.gpx'
).points;

assert.equal(previewInfoText(sourcePoints), `39:18${separator}3.66 ${km}`);
assert.equal(previewInfoText(referencePoints), `5.33 ${km}`);

// Empty input must hide the metrics instead of printing a zero-length track.
assert.equal(previewInfoText([]), '');

// A 0/0 coordinate is a placeholder in the core and must not create a jump.
const withPlaceholder = [
  { lat: 0, lon: 0, timeMs: Date.UTC(2026, 0, 1, 0, 0, 0) },
  { lat: 55.7558, lon: 37.6173, timeMs: Date.UTC(2026, 0, 1, 0, 0, 1) }
];
assert.equal(previewInfoText(withPlaceholder), `0:01${separator}0 ${meter}`);

console.log(`PREVIEW_META fixed="${fixedCaption}" merged="${mergedCaption}"`);
console.log(`PREVIEW_META source="${previewInfoText(sourcePoints)}"`);
console.log(`PREVIEW_META reference="${previewInfoText(referencePoints)}"`);
