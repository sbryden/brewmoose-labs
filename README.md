# BrewMoose Labs

Static landing site and hosted sub-projects for [brewmooselabs.com](https://brewmooselabs.com), deployed on **Cloudflare Pages**.

## Projects

- **Homepage** (`site/index.html`) — Minimal dark monospace landing page featuring the Moose Runner mini-game (`Space` / tap / click to jump) and project links.
- **Scion** (`https://scion.brewmooselabs.com`) — Formerly *GreenThumb*; hosted externally on its own subdomain.
- **King Bullet** (`/king-bullet`) — Pre-built static FPS target range game served from `site/king-bullet/`.
- **TravelStops** (`https://travelstops.brewmooselabs.com`) — Hosted externally on its own subdomain.

## Repository Layout

```text
.
├── .github/
│   ├── dependabot.yml          # Weekly GitHub Actions SHA updates
│   └── workflows/
│       ├── ci.yml              # Static site validation on PRs and pushes
│       └── deploy.yml          # Validated production deploy + smoke test
├── scripts/
│   ├── setup-github.mjs        # One-time GitHub env, secrets, and branch protection setup
│   └── validate-site.mjs       # Zero-dependency HTML, SVG, link, and header checker
├── site/                       # Cloudflare Pages publish directory
│   ├── _headers                # Security and asset caching headers
│   ├── favicon.svg
│   ├── index.html              # Homepage + Moose Runner game
│   └── king-bullet/            # Pre-built King Bullet static bundle
│       ├── assets/
│       ├── favicon.svg
│       └── index.html
└── README.md
```

## Local Development

No build step or package installation is required.

Preview `site/` locally with any static server, for example:

```bash
python -m http.server 8080 --directory site
```

Run the static site validator before opening a PR or pushing:

```bash
node scripts/validate-site.mjs
```

The validator checks:
- Required site files and `_headers` exist, and no stray/sensitive files (`.env*`, `.wrangler`, `*.map`, `*.key`, etc.) are inside `site/`.
- Valid HTML document structure (`<!DOCTYPE html>`, required tags, non-empty `<title>`).
- No `javascript:` URLs, unencrypted `http://` URLs, protocol-relative URLs, or bare domains missing a scheme.
- All root-relative and relative `href`/`src` targets resolve inside `site/`.
- All SVGs are well-formed and contain no `<script>` elements.
- Required security headers (`X-Frame-Options`, `X-Content-Type-Options`, `Referrer-Policy`) are declared in `site/_headers`.

## CI/CD & Deployment

### Workflows

- **CI** (`.github/workflows/ci.yml`) — Runs `node scripts/validate-site.mjs` on pull requests targeting `main`, pushes to `main`, and manual dispatches.
- **Deploy** (`.github/workflows/deploy.yml`) — Runs validation first, dynamically resolves the Cloudflare Pages project `brewmooselabs`'s configured `production_branch`, deploys `site/` to it, verifies the deployment landed in `production`, and runs a post-deploy smoke test checking:
  - `https://brewmooselabs.com/` returns HTTP 200 and includes the expected homepage links.
  - `https://brewmooselabs.com/king-bullet/` returns HTTP 200.
  - Security headers (`X-Frame-Options`, `X-Content-Type-Options`) are present on responses.

### Security Hardening

- **Full commit SHA pinning** for all GitHub Actions (`actions/checkout`, `cloudflare/wrangler-action`), kept up to date via `.github/dependabot.yml`.
- **Least-privilege permissions** — Top-level `permissions: {}` with minimal job-level scopes (`contents: read` for validation, `contents: read` + `deployments: write` for deploys).
- **No persisted credentials** — `persist-credentials: false` on every checkout step.
- **Secret isolation** — PR validation never receives Cloudflare secrets; secret presence is checked via boolean env vars without interpolating secret values into shell commands.
- **Safe concurrency** — CI cancels superseded runs per ref; production deploys serialize with `cancel-in-progress: false` so in-flight deploys are never interrupted.
- **Timeouts** — Explicit `timeout-minutes` on every job.
- **HTTP headers** — `site/_headers` sets `X-Frame-Options: DENY`, `X-Content-Type-Options: nosniff`, `Referrer-Policy: strict-origin-when-cross-origin`, `Permissions-Policy: camera=(), microphone=(), geolocation=()`, and immutable caching for `/king-bullet/assets/*`.

### One-Time GitHub Setup

To enable automated deploys and apply the recommended GitHub protections, run the setup script (requires an authenticated [GitHub CLI](https://cli.github.com/) via `gh auth login`):

```bash
# Preview changes without modifying GitHub
node scripts/setup-github.mjs --dry-run

# Apply environment policy, secrets, and main branch protection
node scripts/setup-github.mjs
```

Useful flags:
- `--skip-secrets` — Configure only the `production` environment and `main` branch protection.
- `--skip-branch-protection` — Leave `main` branch protection unchanged.
- `--enforce-admins` — Also enforce branch protection rules for repository administrators (defaults to `false` for solo maintenance).
- `--repo <owner/name>` — Target a specific repository instead of auto-detecting from `gh`.

You can also pass `CLOUDFLARE_ACCOUNT_ID` and `CLOUDFLARE_API_TOKEN` via environment variables instead of entering them interactively (token input is masked).

| Secret | Description |
| --- | --- |
| `CLOUDFLARE_API_TOKEN` | Scoped **only** to `Account` → `Cloudflare Pages: Edit` |
| `CLOUDFLARE_ACCOUNT_ID` | Your Cloudflare Account ID |

Manual equivalent in GitHub UI:
1. **Settings → Environments → `production`** — Add the two secrets above and restrict deployment branches to `main` only.
2. **Settings → Branches → `main`** — Require a pull request and the `Validate static site` status check before merging (disabling force pushes and branch deletion).

### Manual Deploy Fallback

If deploying outside GitHub Actions:

```bash
npx wrangler pages deploy site --project-name=brewmooselabs --branch=main
```
