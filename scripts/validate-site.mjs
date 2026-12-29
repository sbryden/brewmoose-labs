import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const SITE_DIR = path.resolve(__dirname, '..', 'site');

const REQUIRED_FILES = [
  'index.html',
  'favicon.svg',
  'king-bullet/index.html',
  'king-bullet/favicon.svg',
  '_headers',
];

const DISALLOWED_NAMES = new Set([
  '.DS_Store',
  'Thumbs.db',
  '.wrangler',
  '.git',
  '.gitignore',
]);

const DISALLOWED_EXTENSIONS = new Set([
  '.map',
  '.bak',
  '.tmp',
  '.log',
  '.pem',
  '.key',
]);

const REQUIRED_HEADERS = [
  'X-Frame-Options',
  'X-Content-Type-Options',
  'Referrer-Policy',
];

const errors = [];
let htmlCount = 0;
let svgCount = 0;
let linkCount = 0;

function isDisallowedEntry(name) {
  if (name === '_headers' || name === '_redirects') {
    return false;
  }
  if (DISALLOWED_NAMES.has(name)) {
    return true;
  }
  if (name === '.env' || name.startsWith('.env.')) {
    return true;
  }
  const ext = path.extname(name).toLowerCase();
  return DISALLOWED_EXTENSIONS.has(ext);
}

function walkSite(dir, results = { html: [], svg: [] }) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const fullPath = path.join(dir, entry.name);
    const relPath = path.relative(SITE_DIR, fullPath);

    if (isDisallowedEntry(entry.name)) {
      errors.push(`Disallowed entry inside site/: ${relPath}`);
      continue;
    }

    if (entry.isDirectory()) {
      walkSite(fullPath, results);
    } else if (entry.isFile()) {
      const ext = path.extname(entry.name).toLowerCase();
      if (ext === '.html') {
        results.html.push(fullPath);
      } else if (ext === '.svg') {
        results.svg.push(fullPath);
      }
    }
  }
  return results;
}

function isFile(filePath) {
  try {
    return statSync(filePath).isFile();
  } catch {
    return false;
  }
}

function isWithinDir(target, base) {
  const rel = path.relative(base, target);
  return rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

function stripHtmlComments(content) {
  return content.replace(/<!--[\s\S]*?-->/g, '');
}

function validateHtmlFile(filePath) {
  htmlCount += 1;
  const relPath = path.relative(SITE_DIR, filePath);
  const raw = readFileSync(filePath, 'utf8');
  const trimmed = raw.replace(/^\uFEFF/, '').trimStart();

  if (!/^<!DOCTYPE\s+html>/i.test(trimmed)) {
    errors.push(`${relPath}: missing leading <!DOCTYPE html>`);
  }

  for (const tag of ['<html', '<head>', '</head>', '<body>', '</body>', '</html>']) {
    if (!trimmed.toLowerCase().includes(tag)) {
      errors.push(`${relPath}: missing required tag ${tag}`);
    }
  }

  const titleMatch = trimmed.match(/<title\b[^>]*>([\s\S]*?)<\/title>/i);
  if (!titleMatch || !titleMatch[1].trim()) {
    errors.push(`${relPath}: missing or empty <title>`);
  }

  const withoutComments = stripHtmlComments(raw);
  const attrRegex = /\b(?:href|src)\s*=\s*(?:"([^"]*)"|'([^']*)')/gi;
  let match;

  while ((match = attrRegex.exec(withoutComments)) !== null) {
    const value = (match[1] ?? match[2] ?? '').trim();
    linkCount += 1;

    if (!value) {
      errors.push(`${relPath}: empty href/src attribute`);
      continue;
    }

    const lower = value.toLowerCase();

    if (lower.startsWith('javascript:')) {
      errors.push(`${relPath}: disallowed javascript: URL "${value}"`);
      continue;
    }

    if (lower.startsWith('http://')) {
      errors.push(`${relPath}: unencrypted http:// URL "${value}"`);
      continue;
    }

    if (
      value.startsWith('#') ||
      lower.startsWith('mailto:') ||
      lower.startsWith('data:') ||
      lower.startsWith('tel:')
    ) {
      continue;
    }

    if (lower.startsWith('https://')) {
      try {
        const parsed = new URL(value);
        if (!parsed.hostname || !parsed.hostname.includes('.')) {
          errors.push(`${relPath}: invalid https:// URL hostname "${value}"`);
        }
      } catch {
        errors.push(`${relPath}: malformed https:// URL "${value}"`);
      }
      continue;
    }

    if (value.startsWith('//')) {
      errors.push(`${relPath}: protocol-relative URL "${value}" is disallowed; use https://`);
      continue;
    }

    const cleanTarget = value.split(/[?#]/, 1)[0];

    if (cleanTarget.startsWith('/')) {
      const targetPath = path.resolve(SITE_DIR, '.' + decodeURIComponent(cleanTarget));
      if (!isWithinDir(targetPath, SITE_DIR)) {
        errors.push(`${relPath}: root-relative path escapes site/: "${value}"`);
        continue;
      }
      const exists = isFile(targetPath) || isFile(path.join(targetPath, 'index.html'));
      if (!exists) {
        errors.push(`${relPath}: broken root-relative link "${value}"`);
      }
      continue;
    }

    // Detect bare domains missing a scheme (e.g., scion.brewmooselabs.com)
    const firstSegment = cleanTarget.split('/', 1)[0];
    const relTarget = path.resolve(path.dirname(filePath), decodeURIComponent(cleanTarget));
    const relExists =
      isWithinDir(relTarget, SITE_DIR) &&
      (isFile(relTarget) || isFile(path.join(relTarget, 'index.html')));

    if (!relExists) {
      if (/^[a-z0-9-]+(\.[a-z0-9-]+)+$/i.test(firstSegment)) {
        errors.push(`${relPath}: link looks like a bare domain missing https:// "${value}"`);
      } else {
        errors.push(`${relPath}: broken relative link "${value}"`);
      }
    }
  }
}

function validateSvgFile(filePath) {
  svgCount += 1;
  const relPath = path.relative(SITE_DIR, filePath);
  const content = readFileSync(filePath, 'utf8');

  if (!/<svg\b/i.test(content) || !/<\/svg>/i.test(content)) {
    errors.push(`${relPath}: invalid SVG (missing <svg> or </svg>)`);
  }
  if (/<script\b/i.test(content)) {
    errors.push(`${relPath}: disallowed <script> element inside SVG`);
  }
}

function validateHeadersFile() {
  const headersPath = path.join(SITE_DIR, '_headers');
  if (!isFile(headersPath)) {
    return;
  }
  const content = readFileSync(headersPath, 'utf8');
  for (const header of REQUIRED_HEADERS) {
    const regex = new RegExp(`^\\s*${header}\\s*:`, 'im');
    if (!regex.test(content)) {
      errors.push(`_headers: missing required security header ${header}`);
    }
  }
}

// Entrypoint
if (!existsSync(SITE_DIR)) {
  console.error(`ERROR: site directory not found at ${SITE_DIR}`);
  process.exit(1);
}

for (const req of REQUIRED_FILES) {
  if (!isFile(path.join(SITE_DIR, req))) {
    errors.push(`Missing required file: site/${req}`);
  }
}

const files = walkSite(SITE_DIR);
for (const htmlFile of files.html) {
  validateHtmlFile(htmlFile);
}
for (const svgFile of files.svg) {
  validateSvgFile(svgFile);
}
validateHeadersFile();

if (errors.length > 0) {
  console.error(`Site validation failed with ${errors.length} error(s):`);
  for (const err of errors) {
    console.error(`  - ${err}`);
  }
  process.exit(1);
}

console.log(
  `Site validation passed: ${htmlCount} HTML file(s), ${svgCount} SVG file(s), ${linkCount} link(s) checked.`
);
