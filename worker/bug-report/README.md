# TrackFix bug-report Worker

Accepts a multipart POST from TrackFix Web and TrackFix Android, creates a public
GitHub issue in `RomanLyavin/TrackFix`, commits the attached `.gpx`/`.fit` files
to the `bug-reports` branch, and adds links to them in the issue body.

## GitHub App

Create or configure a GitHub App with these repository permissions:

- Issues: read and write
- Contents: read and write

Install it on `RomanLyavin/TrackFix`. You need:

- Client ID (recommended JWT issuer, shown as `Iv1....` on the App settings page)
- App ID (fallback issuer)
- Installation ID (the numeric ID from the installation)
- Private key

The Worker uses `GITHUB_CLIENT_ID` as the JWT `iss` when it is set, and falls
back to `GITHUB_APP_ID` otherwise.

The Worker expects an unencrypted PKCS#8 private key. GitHub often downloads a
PKCS#1 key (`BEGIN RSA PRIVATE KEY`); convert it first:

```powershell
openssl pkcs8 -topk8 -nocrypt -in app-private-key.pem -out app-private-key.pkcs8.pem
```

## Local secrets

Copy `.dev.vars.example` to `.dev.vars` and fill in the three values. `.dev.vars`
is ignored by Git. The private key can be stored as one line with literal `\n`
escapes, as in the example.

For a deployed Worker, set the same values as Cloudflare secrets instead:

```powershell
npx wrangler secret put GITHUB_CLIENT_ID
npx wrangler secret put GITHUB_APP_ID
npx wrangler secret put GITHUB_INSTALLATION_ID
npx wrangler secret put GITHUB_PRIVATE_KEY
```

`GITHUB_OWNER`, `GITHUB_REPO` and `BUG_REPORT_BRANCH` are public variables in
`wrangler.toml`.

## Deploy

```powershell
cd worker/bug-report
npm install
npm test
npx wrangler deploy
```

After deployment, replace the placeholder in these two places with the real
HTTPS Worker URL:

- `docs/js/bug-report-config.js` — `BUG_REPORT_ENDPOINT`
- `app/src/main/res/values/strings.xml` — `bug_report_endpoint`

## Limits and behavior

- Only `.gpx` and `.fit` files are accepted.
- The total size of all attachments in one report is limited to 20 MB.
- The email and comment are written into the public issue body.
- Files are stored under `reports/<issue number>/` on the `bug-reports` branch.
- The response contains `issueUrl` and `issueNumber`.
