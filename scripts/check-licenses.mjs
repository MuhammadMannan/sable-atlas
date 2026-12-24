// Fails when a dependency's license is not on the reviewed list (docs/licensing.md).
// Usage: node scripts/check-licenses.mjs [--rust]
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

const allowed = new Set([
  '0BSD',
  'Apache-2.0',
  'Apache-2.0 WITH LLVM-exception',
  'BlueOak-1.0.0',
  'BSD-2-Clause',
  'BSD-3-Clause',
  'CC0-1.0',
  'CC-BY-4.0',
  'CDLA-Permissive-2.0',
  'ISC',
  'MIT',
  'MIT-0',
  'MPL-2.0',
  'OFL-1.1',
  'Python-2.0',
  'Unicode-3.0',
  'Unlicense',
  'Zlib',
]);

// Handles the flat "A OR B" and "A AND B" forms, plus Cargo's old "A/B" spelling.
// Anything more complex fails and needs a person to look at it.
function isAllowed(expression) {
  if (!expression) return false;
  const flat = expression.replaceAll('/', ' OR ').replace(/[()]/g, '');
  if (flat.includes(' AND ') && flat.includes(' OR ')) {
    return flat.split(/ AND | OR /).every((id) => allowed.has(id.trim()));
  }
  if (flat.includes(' AND '))
    return flat.split(' AND ').every((id) => allowed.has(id.trim()));
  return flat.split(' OR ').some((id) => allowed.has(id.trim()));
}

function npmPackages() {
  const lock = JSON.parse(readFileSync('package-lock.json', 'utf8'));
  return Object.entries(lock.packages)
    .filter(([path, info]) => path.includes('node_modules/') && !info.link)
    .map(([path, info]) => ({
      name: `${path.split('node_modules/').pop()}@${info.version}`,
      license: info.license,
    }));
}

function rustPackages() {
  const manifest = 'apps/desktop/src-tauri/Cargo.toml';
  const output = execFileSync(
    'cargo',
    ['metadata', '--locked', '--format-version', '1', '--manifest-path', manifest],
    { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 },
  );
  return JSON.parse(output)
    .packages.filter((info) => info.source)
    .map((info) => ({ name: `${info.name}@${info.version}`, license: info.license }));
}

const packages = process.argv.includes('--rust') ? rustPackages() : npmPackages();
const rejected = packages.filter(({ license }) => !isAllowed(license));
for (const { name, license } of rejected) {
  console.error(`${name}: ${license ?? 'no license declared'}`);
}
console.log(`${packages.length} dependencies checked, ${rejected.length} need review.`);
process.exitCode = rejected.length > 0 || packages.length === 0 ? 1 : 0;
