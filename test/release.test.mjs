// Calendar versioning: YY.MAJOR.MINOR.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { nextVersion } from '../scripts/release.mjs';

test('major and minor bumps within a year', () => {
  assert.equal(nextVersion('27.1.0', 'minor', 2027), '27.1.1');
  assert.equal(nextVersion('27.1.4', 'major', 2027), '27.2.0');
  assert.equal(nextVersion('27.9.9', 'minor', 2027), '27.9.10');
});

test('a new year starts at YY.1.0', () => {
  assert.equal(nextVersion('27.4.2', 'minor', 2028), '28.1.0');
  assert.equal(nextVersion('27.4.2', 'major', 2028), '28.1.0');
});

test('the year never goes backwards (releasing in late 2026 while on 27.x)', () => {
  assert.equal(nextVersion('27.1.0', 'minor', 2026), '27.1.1');
  assert.equal(nextVersion('27.1.0', 'major', 2026), '27.2.0');
});

test('bad input is refused', () => {
  assert.throws(() => nextVersion('0.1.0', 'minor', 2027), /not YY.MAJOR.MINOR/);
  assert.throws(() => nextVersion('2027.1.0', 'minor', 2027), /not YY.MAJOR.MINOR/);
  assert.throws(() => nextVersion('27.1.0', 'patch', 2027), /major or minor/);
});

test('package.json and manifest.json carry a YY.MAJOR.MINOR version', () => {
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  const manifest = JSON.parse(readFileSync(new URL('../manifest.json', import.meta.url), 'utf8'));
  assert.match(pkg.version, /^[1-9]\d\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/);
  assert.equal(manifest.version, pkg.version);
});
