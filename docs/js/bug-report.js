import { WEB_VERSION } from '../version.js';
import { BUG_REPORT_ENDPOINT } from './bug-report-config.js';
import { BUG_REPORT_TEXTS } from './bug-report-texts.js';

export const MAX_BUG_REPORT_BYTES = 20 * 1024 * 1024;
const ALLOWED_EXTENSIONS = new Set(['gpx', 'fit']);
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export function fileExtension(name) {
  const index = String(name || '').lastIndexOf('.');
  return index < 0 ? '' : String(name).slice(index + 1).toLowerCase();
}

export function validateBugReportFiles(files) {
  const list = Array.from(files || []);
  if (!list.length) {
    return { ok: false, message: BUG_REPORT_TEXTS.needFiles };
  }
  let total = 0;
  for (const file of list) {
    if (!ALLOWED_EXTENSIONS.has(fileExtension(file.name))) {
      return { ok: false, message: BUG_REPORT_TEXTS.wrongExtension };
    }
    total += Number(file.size || 0);
  }
  if (total > MAX_BUG_REPORT_BYTES) {
    return { ok: false, message: BUG_REPORT_TEXTS.tooLarge };
  }
  return { ok: true, files: list };
}

export function isValidEmail(value) {
  return EMAIL_PATTERN.test(String(value || '').trim());
}

export function buildBugReportForm({ files, comment, email, meta = {} }) {
  const form = new FormData();
  form.append('comment', String(comment || '').trim());
  form.append('email', String(email || '').trim());
  form.append('client', String(meta.client || 'web'));
  form.append('version', String(meta.version || 'unknown'));
  form.append('mode', String(meta.mode || 'unknown'));
  form.append('settings', JSON.stringify(meta.settings || {}));
  files.forEach((file) => form.append('files', file, file.name));
  return form;
}

export async function submitBugReport({ files, comment, email, meta }) {
  const response = await fetch(BUG_REPORT_ENDPOINT, {
    method: 'POST',
    body: buildBugReportForm({ files, comment, email, meta })
  });
  let payload = null;
  try {
    payload = await response.json();
  } catch (error) {
    payload = null;
  }
  if (!response.ok || !payload?.issueUrl) {
    throw new Error(payload?.error || BUG_REPORT_TEXTS.error);
  }
  return payload;
}

function fillTexts(root = document) {
  root.querySelectorAll('[data-bug-report-text]').forEach((node) => {
    const key = node.dataset.bugReportText;
    if (BUG_REPORT_TEXTS[key]) node.textContent = BUG_REPORT_TEXTS[key];
  });
}

function collectMeta() {
  const active = document.querySelector('.tab.is-active');
  const checkbox = (id) => {
    const node = document.getElementById(id);
    return node ? node.checked : null;
  };
  const deviation = document.getElementById('deviation');
  return {
    client: 'web',
    version: WEB_VERSION,
    mode: active?.dataset.panel || 'unknown',
    settings: {
      deviation: deviation ? deviation.value : null,
      fillElevation: checkbox('fill-elevation'),
      followReference: checkbox('follow-reference'),
      detectPauses: checkbox('detect-pauses')
    }
  };
}

export function bindBugReport(root = document) {
  fillTexts(root);
  const dialog = root.getElementById('bug-report-dialog');
  const input = root.getElementById('bug-report-files');
  const list = root.getElementById('bug-report-file-list');
  const comment = root.getElementById('bug-report-comment');
  const email = root.getElementById('bug-report-email');
  const send = root.getElementById('bug-report-send');
  const status = root.getElementById('bug-report-status');
  const link = root.getElementById('bug-report-issue-link');
  if (!dialog || !input || !list || !comment || !email || !send || !status || !link) return;

  const setStatus = (text, isError = false) => {
    status.textContent = text;
    status.classList.toggle('is-error', isError);
  };

  const renderFiles = () => {
    const files = Array.from(input.files || []);
    list.replaceChildren();
    files.forEach((file) => {
      const item = document.createElement('li');
      item.textContent = file.name;
      list.append(item);
    });
    setStatus(`${BUG_REPORT_TEXTS.selected} ${files.length}`);
    link.hidden = true;
  };

  input.addEventListener('change', renderFiles);
  send.addEventListener('click', async () => {
    const validated = validateBugReportFiles(input.files);
    if (!validated.ok) {
      setStatus(validated.message, true);
      return;
    }
    if (!comment.value.trim()) {
      setStatus(BUG_REPORT_TEXTS.needComment, true);
      return;
    }
    if (!isValidEmail(email.value)) {
      setStatus(BUG_REPORT_TEXTS.invalidEmail, true);
      return;
    }
    send.disabled = true;
    link.hidden = true;
    setStatus(BUG_REPORT_TEXTS.sending);
    try {
      const result = await submitBugReport({
        files: validated.files,
        comment: comment.value,
        email: email.value,
        meta: collectMeta()
      });
      link.href = result.issueUrl;
      link.textContent = BUG_REPORT_TEXTS.openIssue;
      link.hidden = false;
      setStatus(BUG_REPORT_TEXTS.success);
    } catch (error) {
      setStatus(error.message || BUG_REPORT_TEXTS.error, true);
    } finally {
      send.disabled = false;
    }
  });
}
