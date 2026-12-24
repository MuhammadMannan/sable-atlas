// Usage: node scripts/check-spike-report.mjs <report.json>
import { readFileSync } from 'node:fs';

const EXPECTED_CHECKS = 7;

const text = readFileSync(process.argv[2], 'utf8');
console.log(text);
const { checks = [], platform, error } = JSON.parse(text);
const passed =
  platform?.kind === 'desktop' &&
  checks.length === EXPECTED_CHECKS &&
  checks.every((check) => check.passed);
console.log(
  passed ? 'Rendering check passed.' : `Rendering check FAILED. ${error ?? ''}`.trimEnd(),
);
process.exitCode = passed ? 0 : 1;
