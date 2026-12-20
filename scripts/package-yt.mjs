import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const projectRoot = path.resolve(__dirname, '..');
const distDir = path.join(projectRoot, 'dist');
const zipPath = path.join(projectRoot, 'dist-yt-playable.zip');

const MiB = 1024 * 1024;
const LIMIT_INITIAL_SHOULD = 15 * MiB;
const LIMIT_FILE_MUST = 30 * MiB;
const LIMIT_TOTAL_MUST = 250 * MiB;
const LIMIT_MAX_FILES = 8000;

const ALLOWED_FILENAME_RE = /^[A-Za-z0-9_.\-/]+$/;
const ALLOWED_EXTERNAL_URLS = new Set([
  'https://www.youtube.com/game_api/v1',
]);

// Non-network XML namespace strings that may exist inside SVG/DOM templates or libraries
const NON_NETWORK_XMLNS_PREFIXES = [
  'http://www.w3.org/2000/svg',
  'http://www.w3.org/1999/xlink',
  'http://www.w3.org/1999/xhtml',
  'http://www.w3.org/2000/xmlns/',
];

function walkFiles(dir, baseDir = dir) {
  const results = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...walkFiles(full, baseDir));
    } else if (entry.isFile()) {
      const rel = path.relative(baseDir, full).split(path.sep).join('/');
      const stat = fs.statSync(full);
      results.push({ full, rel, size: stat.size });
    }
  }
  return results;
}

function formatBytes(bytes) {
  if (bytes >= MiB) return `${(bytes / MiB).toFixed(2)} MiB`;
  return `${(bytes / 1024).toFixed(1)} KiB`;
}

function main() {
  if (!fs.existsSync(distDir)) {
    console.error(`ERROR: dist directory not found at ${distDir}. Run "npm run build" first.`);
    process.exit(1);
  }

  const indexHtmlPath = path.join(distDir, 'index.html');
  if (!fs.existsSync(indexHtmlPath)) {
    console.error('ERROR: dist/index.html missing.');
    process.exit(1);
  }

  const files = walkFiles(distDir);
  if (files.length === 0) {
    console.error('ERROR: dist directory is empty.');
    process.exit(1);
  }
  if (files.length > LIMIT_MAX_FILES) {
    console.error(`ERROR: File count ${files.length} exceeds YouTube Playables max (${LIMIT_MAX_FILES}).`);
    process.exit(1);
  }

  let totalBytes = 0;
  let initialBundleBytes = 0;
  const errors = [];
  const warnings = [];

  const indexHtml = fs.readFileSync(indexHtmlPath, 'utf8');
  if (!indexHtml.includes('https://www.youtube.com/game_api/v1')) {
    errors.push('dist/index.html is missing the official https://www.youtube.com/game_api/v1 script tag.');
  }

  const firstScriptMatch = indexHtml.match(/<script\b[^>]*>/i);
  if (!firstScriptMatch || !firstScriptMatch[0].includes('https://www.youtube.com/game_api/v1')) {
    errors.push('https://www.youtube.com/game_api/v1 MUST be the very first <script> tag in dist/index.html.');
  }

  for (const file of files) {
    totalBytes += file.size;

    // Filename compliance: [A-Za-z0-9_.-] only
    if (!ALLOWED_FILENAME_RE.test(file.rel)) {
      errors.push(`Invalid filename characters (must match [A-Za-z0-9_.-]): ${file.rel}`);
    }

    if (file.size >= LIMIT_FILE_MUST) {
      errors.push(`File ${file.rel} (${formatBytes(file.size)}) exceeds 30 MiB limit.`);
    }

    // All static web assets in our SPA load on boot -> count all toward initial bundle
    initialBundleBytes += file.size;

    // Audit text assets for disallowed external URLs
    if (/\.(html|js|css|json)$/i.test(file.rel)) {
      const content = fs.readFileSync(file.full, 'utf8');
      const urlMatches = content.match(/https?:\/\/[^\s"'`)<>\\]+/g) ?? [];
      for (const rawUrl of urlMatches) {
        const cleanUrl = rawUrl.replace(/[.,;:'")\]}>]+$/, '');
        if (ALLOWED_EXTERNAL_URLS.has(cleanUrl)) continue;
        if (NON_NETWORK_XMLNS_PREFIXES.some((prefix) => cleanUrl.startsWith(prefix))) continue;
        if (
          (file.rel.includes('phaser') || file.rel.includes('three')) &&
          (cleanUrl.includes('phaser.io') ||
            cleanUrl.includes('threejs.org') ||
            cleanUrl.includes('github.com') ||
            cleanUrl.includes('mozilla.org') ||
            cleanUrl.includes('opensource.org') ||
            cleanUrl.includes('khronos.org') ||
            cleanUrl.includes('w3.org') ||
            cleanUrl.includes('photonstorm') ||
            cleanUrl.includes('creativecommons') ||
            cleanUrl.includes('shadertoy'))
        ) {
          warnings.push(`Non-fetched metadata/string URL inside vendor chunk ${file.rel}: ${cleanUrl}`);
          continue;
        }
        errors.push(`Disallowed external URL found in ${file.rel}: ${cleanUrl}`);
      }
    }
  }

  if (initialBundleBytes >= LIMIT_INITIAL_SHOULD) {
    errors.push(
      `Initial bundle (${formatBytes(initialBundleBytes)}) exceeds 15 MiB YouTube Playables target.`,
    );
  }
  if (totalBytes >= LIMIT_TOTAL_MUST) {
    errors.push(`Total bundle (${formatBytes(totalBytes)}) exceeds 250 MiB YouTube Playables limit.`);
  }

  if (errors.length > 0) {
    console.error('\nYouTube Playables compliance check FAILED:');
    for (const err of errors) console.error(`  - ${err}`);
    process.exit(1);
  }

  // Build ZIP with index.html strictly at root
  if (fs.existsSync(zipPath)) {
    fs.unlinkSync(zipPath);
  }
  execFileSync('zip', ['-r', '-q', zipPath, '.'], { cwd: distDir });

  // Verify ZIP root contains index.html directly
  const zipEntries = execFileSync('unzip', ['-Z1', zipPath], { encoding: 'utf8' })
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);

  if (!zipEntries.includes('index.html')) {
    console.error('ERROR: index.html is NOT at the root of dist-yt-playable.zip!');
    console.error('Entries:', zipEntries);
    process.exit(1);
  }

  const zipStat = fs.statSync(zipPath);

  console.log('\n============================================================');
  console.log(' YouTube Playables Package Report — Neon Serpent Arena');
  console.log('============================================================');
  console.log(` Output ZIP       : ${zipPath}`);
  console.log(` ZIP Root Check   : PASS (index.html at root)`);
  console.log(` Total Files      : ${files.length} / ${LIMIT_MAX_FILES}`);
  console.log(` Initial Bundle   : ${formatBytes(initialBundleBytes)} / 15.00 MiB (PASS)`);
  console.log(` Uncompressed Tot : ${formatBytes(totalBytes)} / 250.00 MiB (PASS)`);
  console.log(` Compressed ZIP   : ${formatBytes(zipStat.size)}`);
  console.log('------------------------------------------------------------');
  console.log(' Files in bundle:');
  for (const file of files.sort((a, b) => b.size - a.size)) {
    console.log(`   - ${file.rel.padEnd(36)} ${formatBytes(file.size).padStart(10)}`);
  }
  if (warnings.length > 0) {
    console.log('------------------------------------------------------------');
    console.log(` Vendor informational URLs (${warnings.length}, non-fetched strings only)`);
  }
  console.log('============================================================\n');
}

main();
