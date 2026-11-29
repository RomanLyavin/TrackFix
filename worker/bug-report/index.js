import { commitAttachments, createIssue, installationToken, updateIssueBody } from './github.js';
import {
  HttpError,
  buildIssueBody,
  issueTitle,
  parseBugReportRequest
} from './validation.js';

function json(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8' }
  });
}

function withCors(response, request) {
  const headers = new Headers(response.headers);
  headers.set('Access-Control-Allow-Origin', '*');
  headers.set('Access-Control-Allow-Methods', 'POST, OPTIONS');
  headers.set('Access-Control-Allow-Headers', 'Content-Type');
  return new Response(response.body, { status: response.status, headers });
}

export default {
  async fetch(request, env) {
    if (request.method === 'OPTIONS') {
      return withCors(new Response(null, { status: 204 }), request);
    }
    if (request.method !== 'POST') {
      return withCors(json({ ok: false, error: 'POST is required' }, 405), request);
    }
    try {
      const report = await parseBugReportRequest(request);
      const token = await installationToken(env);
      const issue = await createIssue(
        token,
        env,
        issueTitle(report),
        buildIssueBody(report)
      );
      const links = await commitAttachments(token, env, issue.number, report.files);
      await updateIssueBody(token, env, issue.number, buildIssueBody(report, links));
      return withCors(json({
        ok: true,
        issueNumber: issue.number,
        issueUrl: issue.html_url
      }, 201), request);
    } catch (error) {
      // Log only the error name and message. Never log env values or tokens.
      console.error('Bug report failed', {
        name: error?.name,
        message: error?.message
      });
      const knownError = error instanceof HttpError;
      const status = knownError ? error.status : 500;
      const message = knownError ? error.message : 'Internal bug-report error';
      return withCors(json({ ok: false, error: message }, status), request);
    }
  }
};
