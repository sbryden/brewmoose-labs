import { execFileSync } from 'node:child_process';
import readline from 'node:readline/promises';

const USAGE = `Usage: node scripts/setup-github.mjs [options]

Automates one-time GitHub CI/CD hardening via the GitHub CLI (gh):
  1. Creates/updates the 'production' environment restricted to branch 'main'
  2. Sets CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_API_TOKEN in 'production'
  3. Configures branch protection on 'main' requiring 'Validate static site'

Options:
  --repo <owner/name>       Target repository (default: auto-detect via gh)
  --dry-run                 Preview actions without modifying GitHub
  --skip-secrets            Do not prompt for or set Cloudflare secrets
  --skip-branch-protection  Do not modify 'main' branch protection rules
  --enforce-admins          Enforce branch protection rules for admins too
  -h, --help                Show this help message

Environment variables (optional; prompted interactively if unset on a TTY):
  CLOUDFLARE_ACCOUNT_ID     32-character hex Cloudflare Account ID
  CLOUDFLARE_API_TOKEN      Token scoped to Account > Cloudflare Pages: Edit
`;

function parseArgs(argv) {
  const opts = {
    repo: null,
    dryRun: false,
    skipSecrets: false,
    skipBranchProtection: false,
    enforceAdmins: false,
    help: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') {
      opts.help = true;
    } else if (arg === '--dry-run') {
      opts.dryRun = true;
    } else if (arg === '--skip-secrets') {
      opts.skipSecrets = true;
    } else if (arg === '--skip-branch-protection') {
      opts.skipBranchProtection = true;
    } else if (arg === '--enforce-admins') {
      opts.enforceAdmins = true;
    } else if (arg === '--repo') {
      const value = argv[i + 1];
      if (!value || value.startsWith('-')) {
        throw new Error('Missing value for --repo <owner/name>.');
      }
      if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(value)) {
        throw new Error(`Invalid repository format "${value}". Expected <owner/name>.`);
      }
      opts.repo = value;
      i += 1;
    } else {
      throw new Error(`Unknown option: ${arg}`);
    }
  }

  return opts;
}

function gh(args, { input, capture = true } = {}) {
  return execFileSync('gh', args, {
    encoding: 'utf8',
    input,
    stdio: [input !== undefined ? 'pipe' : 'ignore', capture ? 'pipe' : 'inherit', 'pipe'],
  });
}

function ensureGhAuthenticated() {
  try {
    gh(['auth', 'status']);
  } catch (err) {
    if (err.code === 'ENOENT') {
      throw new Error('GitHub CLI (gh) is not installed or not on PATH. Install it from https://cli.github.com/.');
    }
    throw new Error('GitHub CLI is not authenticated. Run `gh auth login` first.');
  }
}

function resolveRepo(explicitRepo) {
  if (explicitRepo) {
    return explicitRepo;
  }
  try {
    const repo = gh(['repo', 'view', '--json', 'nameWithOwner', '--jq', '.nameWithOwner']).trim();
    if (!repo || !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo)) {
      throw new Error('Unexpected repository identifier returned by gh.');
    }
    return repo;
  } catch {
    throw new Error('Could not detect repository via `gh repo view`. Pass --repo <owner/name>.');
  }
}

async function promptPlain(question) {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  try {
    return (await rl.question(question)).trim();
  } finally {
    rl.close();
  }
}

function promptMasked(question) {
  return new Promise((resolve, reject) => {
    const stdin = process.stdin;
    let value = '';

    process.stdout.write(question);
    stdin.setRawMode(true);
    stdin.resume();
    stdin.setEncoding('utf8');

    const cleanup = () => {
      stdin.removeListener('data', onData);
      stdin.setRawMode(false);
      stdin.pause();
      process.stdout.write('\n');
    };

    const onData = (chunk) => {
      for (const ch of chunk) {
        if (ch === '\r' || ch === '\n') {
          cleanup();
          resolve(value.trim());
          return;
        }
        if (ch === '\u0003') {
          cleanup();
          reject(new Error('Aborted by user.'));
          return;
        }
        if (ch === '\u007f' || ch === '\b') {
          if (value.length > 0) {
            value = value.slice(0, -1);
          }
          continue;
        }
        if (ch >= ' ') {
          value += ch;
        }
      }
    };

    stdin.on('data', onData);
  });
}

async function configureEnvironment(repo, dryRun) {
  const envPayload = {
    deployment_branch_policy: {
      protected_branches: false,
      custom_branch_policies: true,
    },
  };
  const policyPayload = { name: 'main', type: 'branch' };

  if (dryRun) {
    console.log(`\n[dry-run] PUT repos/${repo}/environments/production`);
    console.log(JSON.stringify(envPayload, null, 2));
    console.log(`[dry-run] Ensure deployment branch policy on 'production':`);
    console.log(JSON.stringify(policyPayload, null, 2));
    return 'previewed';
  }

  console.log(`\n[1/3] Configuring 'production' environment on ${repo}...`);
  gh(['api', '--method', 'PUT', `repos/${repo}/environments/production`, '--input', '-'], {
    input: JSON.stringify(envPayload),
  });

  let policies = [];
  try {
    const raw = gh(['api', `repos/${repo}/environments/production/deployment-branch-policies`]);
    const parsed = JSON.parse(raw);
    policies = Array.isArray(parsed.branch_policies) ? parsed.branch_policies : [];
  } catch {
    policies = [];
  }

  const hasMainPolicy = policies.some((p) => p.name === 'main' && p.type === 'branch');
  if (hasMainPolicy) {
    console.log("  - Branch policy for 'main' already exists.");
  } else {
    gh(
      [
        'api',
        '--method',
        'POST',
        `repos/${repo}/environments/production/deployment-branch-policies`,
        '--input',
        '-',
      ],
      { input: JSON.stringify(policyPayload) }
    );
    console.log("  - Added deployment branch policy restricting 'production' to 'main'.");
  }

  return 'configured';
}

async function configureSecrets(repo, opts) {
  if (opts.skipSecrets) {
    console.log('\n[2/3] Skipping Cloudflare secrets (--skip-secrets).');
    return 'skipped';
  }

  if (opts.dryRun) {
    const hasAccountEnv = Boolean(process.env.CLOUDFLARE_ACCOUNT_ID?.trim());
    const hasTokenEnv = Boolean(process.env.CLOUDFLARE_API_TOKEN?.trim());
    console.log(`\n[dry-run] Set secrets in '${repo}' environment 'production':`);
    console.log(`  - CLOUDFLARE_ACCOUNT_ID (${hasAccountEnv ? 'detected in env' : 'would prompt interactively'})`);
    console.log(`  - CLOUDFLARE_API_TOKEN (${hasTokenEnv ? 'detected in env' : 'would prompt interactively (masked)'})`);
    return 'previewed';
  }

  console.log(`\n[2/3] Setting Cloudflare secrets in 'production' environment on ${repo}...`);

  let accountId = process.env.CLOUDFLARE_ACCOUNT_ID?.trim() ?? '';
  let apiToken = process.env.CLOUDFLARE_API_TOKEN?.trim() ?? '';

  if (!accountId || !apiToken) {
    if (!process.stdin.isTTY) {
      throw new Error(
        'Missing CLOUDFLARE_ACCOUNT_ID or CLOUDFLARE_API_TOKEN in a non-interactive session. Set both environment variables or pass --skip-secrets.'
      );
    }
    if (!accountId) {
      accountId = await promptPlain('  Enter CLOUDFLARE_ACCOUNT_ID: ');
    }
    if (!apiToken) {
      apiToken = await promptMasked('  Enter CLOUDFLARE_API_TOKEN (hidden): ');
    }
  }

  if (!accountId) {
    throw new Error('CLOUDFLARE_ACCOUNT_ID cannot be empty.');
  }
  if (!/^[0-9a-f]{32}$/i.test(accountId)) {
    console.warn('  ! Warning: CLOUDFLARE_ACCOUNT_ID does not look like a standard 32-character hex ID.');
  }
  if (!apiToken) {
    throw new Error('CLOUDFLARE_API_TOKEN cannot be empty.');
  }

  gh(['secret', 'set', 'CLOUDFLARE_ACCOUNT_ID', '--repo', repo, '--env', 'production'], {
    input: accountId,
  });
  console.log('  - Set CLOUDFLARE_ACCOUNT_ID.');

  gh(['secret', 'set', 'CLOUDFLARE_API_TOKEN', '--repo', repo, '--env', 'production'], {
    input: apiToken,
  });
  console.log('  - Set CLOUDFLARE_API_TOKEN.');

  return 'configured';
}

function configureBranchProtection(repo, opts) {
  if (opts.skipBranchProtection) {
    console.log('\n[3/3] Skipping branch protection (--skip-branch-protection).');
    return 'skipped';
  }

  const payload = {
    required_status_checks: {
      strict: true,
      contexts: ['Validate static site'],
    },
    enforce_admins: opts.enforceAdmins,
    required_pull_request_reviews: {
      dismiss_stale_reviews: true,
      require_code_owner_reviews: false,
      required_approving_review_count: 0,
    },
    restrictions: null,
    required_linear_history: false,
    allow_force_pushes: false,
    allow_deletions: false,
  };

  if (opts.dryRun) {
    console.log(`\n[dry-run] PUT repos/${repo}/branches/main/protection`);
    console.log(JSON.stringify(payload, null, 2));
    return 'previewed';
  }

  console.log(`\n[3/3] Configuring branch protection on 'main' for ${repo}...`);
  gh(['api', '--method', 'PUT', `repos/${repo}/branches/main/protection`, '--input', '-'], {
    input: JSON.stringify(payload),
  });
  console.log(
    `  - Enabled branch protection (requires PR + 'Validate static site', enforce_admins=${opts.enforceAdmins}).`
  );

  return 'configured';
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    process.stdout.write(USAGE);
    return;
  }

  ensureGhAuthenticated();
  const repo = resolveRepo(opts.repo);
  console.log(`Target repository: ${repo}${opts.dryRun ? ' (dry run)' : ''}`);

  const envStatus = await configureEnvironment(repo, opts.dryRun);
  const secretsStatus = await configureSecrets(repo, opts);
  const protectionStatus = configureBranchProtection(repo, opts);

  console.log('\nSummary:');
  console.log(`  - production environment: ${envStatus}`);
  console.log(`  - Cloudflare secrets:     ${secretsStatus}`);
  console.log(`  - main branch protection: ${protectionStatus}`);

  if (opts.dryRun) {
    console.log('\nNo changes were made. Re-run without --dry-run to apply.');
  }
}

main().catch((err) => {
  console.error(`\nERROR: ${err.message}`);
  process.exit(1);
});
