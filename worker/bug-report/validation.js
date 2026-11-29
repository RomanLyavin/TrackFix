import { ISSUE_TEXTS } from './texts.js';

export const MAX_TOTAL_BYTES = 20 * 1024 * 1024;
const ALLOWED_EXTENSIONS = new Set(['gpx', 'fit']);
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function extensionOf(name) {
  const index = name.lastIndexOf('.');
  return index < 0 ? '' : name.slice(index + 1).toLowerCase();
}

export function safeFileName(name, index) {
  const cleaned = String(name || '')
    .replace(/\\/g, '/')
    .split('/')
    .pop()
    .replace(/[\u0000-\u001f<>:"|?*]/g, '_')
    .replace(/\s+/g, '_')
    .slice(0, 100);
  const extension = extensionOf(cleaned);
  const fallback = ALLOWED_EXTENSIONS.has(extension) ? `attachment.${extension}` : 'attachment.gpx';
  return `${String(index + 1).padStart(2, '0')}-${cleaned || fallback}`;
}

export function validateReport({ comment, email, files }) {
  if (!comment) throw new HttpError(400, 'Comment is required');
  if (comment.length > 20000) throw new HttpError(400, 'Comment is too long');
  if (!EMAIL_PATTERN.test(email)) throw new HttpError(400, 'Valid reply email is required');
  if (!files.length) throw new HttpError(400, 'At least one .gpx or .fit file is required');

  let total = 0;
  files.forEach((file) => {
    if (!ALLOWED_EXTENSIONS.has(extensionOf(file.name))) {
      throw new HttpError(400, 'Only .gpx and .fit files are allowed');
    }
    total += file.bytes.byteLength;
  });
  if (total > MAX_TOTAL_BYTES) {
    throw new HttpError(413, 'Attachments exceed 20 MB');
  }
}

export async function parseBugReportRequest(request) {
  const contentType = request.headers.get('content-type') || '';
  if (!contentType.toLowerCase().includes('multipart/form-data')) {
    throw new HttpError(415, 'multipart/form-data is required');
  }
  const form = await request.formData();
  const rawFiles = form.getAll('files');
  const files = [];
  for (const raw of rawFiles) {
    if (!raw || typeof raw.arrayBuffer !== 'function') continue;
    const name = String(raw.name || '');
    const bytes = new Uint8Array(await raw.arrayBuffer());
    files.push({ name, bytes });
  }

  let settings = {};
  try {
    const parsed = JSON.parse(String(form.get('settings') || '{}'));
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) settings = parsed;
  } catch (error) {
    settings = {};
  }

  const report = {
    comment: String(form.get('comment') || '').trim(),
    email: String(form.get('email') || '').trim(),
    client: String(form.get('client') || 'unknown').slice(0, 40),
    version: String(form.get('version') || 'unknown').slice(0, 40),
    mode: String(form.get('mode') || 'unknown').slice(0, 40),
    settings,
    files
  };
  validateReport(report);
  return report;
}

export function buildIssueBody(report, fileLinks = []) {
  const lines = [
    `${ISSUE_TEXTS.comment}:`,
    report.comment,
    '',
    `${ISSUE_TEXTS.email}: ${report.email}`,
    `${ISSUE_TEXTS.client}: ${report.client}`,
    `${ISSUE_TEXTS.version}: ${report.version}`,
    `${ISSUE_TEXTS.mode}: ${report.mode}`,
    `${ISSUE_TEXTS.settings}: \`${JSON.stringify(report.settings)}\``,
    '',
    `${ISSUE_TEXTS.files}:`
  ];
  if (fileLinks.length) {
    fileLinks.forEach((link) => lines.push(`- ${link.url} (${link.bytes} bytes)`));
    lines.push('', ISSUE_TEXTS.fileStorage);
  } else {
    lines.push('-');
  }
  return lines.join('\n');
}

export function issueTitle(report) {
  const firstLine = report.comment.split(/\r?\n/).find((line) => line.trim()) || 'TrackFix';
  return `${ISSUE_TEXTS.title}: ${firstLine.trim().slice(0, 80)}`;
}
