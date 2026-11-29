// Generates Android bug-report strings from the shared code-point module.
// Run from the repository root with:
//   node tools/generate-android-bug-report-strings.mjs
import fs from 'node:fs';
import path from 'node:path';
import { BUG_REPORT_TEXTS as t } from '../docs/js/bug-report-texts.js';

const file = path.resolve('app/src/main/res/values/strings.xml');
const text = fs.readFileSync(file, 'utf8');
const start = '    <!-- BUG_REPORT_STRINGS_START -->';
const end = '    <!-- BUG_REPORT_STRINGS_END -->';
const withoutBlock = text
  .split(start)[0]
  .concat(text.split(end)[1] ?? '');

const escapeXml = (value) => value
  .replace(/&/g, '&amp;')
  .replace(/</g, '&lt;')
  .replace(/>/g, '&gt;');

const entries = [
  ['bug_report_button', t.button],
  ['bug_report_title', t.button],
  ['bug_report_hint', t.hint],
  ['bug_report_send', t.send],
  ['bug_report_files', t.files],
  ['bug_report_choose', t.choose],
  ['bug_report_comment', t.comment],
  ['bug_report_email', t.email],
  ['bug_report_selected', t.selected],
  ['bug_report_sending', t.sending],
  ['bug_report_success', t.success],
  ['bug_report_error', t.error],
  ['bug_report_open_issue', t.openIssue],
  ['bug_report_need_files', t.needFiles],
  ['bug_report_need_comment', t.needComment],
  ['bug_report_too_large', t.tooLarge],
  ['bug_report_wrong_extension', t.wrongExtension],
  ['bug_report_invalid_email', t.invalidEmail],
  ['bug_report_endpoint', 'https://replace-me.workers.dev']
];

const block = [
  start,
  ...entries.map(([name, value]) =>
    `    <string name="${name}">${escapeXml(value)}</string>`),
  end
].join('\n');

const marker = '</resources>';
if (!withoutBlock.includes(marker)) throw new Error('strings.xml has no </resources>');
const updated = withoutBlock.replace(marker, `${block}\n${marker}`);
fs.writeFileSync(file, updated, 'utf8');
console.log(`BUG_REPORT_STRINGS_GENERATED=${entries.length}`);
