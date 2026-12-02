// Release with calendar versioning: YY.MAJOR.MINOR (for example 27.2.1).
//   YY     two-digit year of the release (27 = 2027)
//   MAJOR  a release with new tools, changed behaviour, or anything users must act on
//   MINOR  fixes and small improvements that change nothing users rely on
// The first release of a new year is YY.1.0, whatever came before. The year never goes backwards:
// a release made late in 2026 while the project is already on 27.x stays on 27.x.
//
// Usage:  npm run release -- major        (27.1.4 -> 27.2.0)
//         npm run release -- minor        (27.1.4 -> 27.1.5)
//         npm run release -- minor --dry-run
// This runs `npm version`, which updates package.json, regenerates manifest.json (the "version"
// script in package.json), commits, and tags vYY.MAJOR.MINOR. Then publish and push the tag.
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const CALVER = /^([1-9]\d)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;

export function nextVersion(current, kind, year = new Date().getFullYear()) {
  const m = CALVER.exec(current);
  if (!m) throw new Error(`Current version ${current} is not YY.MAJOR.MINOR.`);
  const [y, major, minor] = m.slice(1).map(Number);
  if (kind !== 'major' && kind !== 'minor') throw new Error('Say which kind of release: major or minor.');
  const yy = year % 100;
  if (yy > y) return `${yy}.1.0`;
  return kind === 'major' ? `${y}.${major + 1}.0` : `${y}.${major}.${minor + 1}`;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const kind = process.argv[2];
  const dryRun = process.argv.includes('--dry-run');
  const { version } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  let next;
  try {
    next = nextVersion(version, kind);
  } catch (err) {
    console.error(`${err.message}\nUsage: npm run release -- major|minor [--dry-run]`);
    process.exit(1);
  }
  console.log(`${version} -> ${next}${dryRun ? ' (dry run, nothing changed)' : ''}`);
  if (!dryRun) {
    execFileSync('npm', ['version', next, '-m', 'Release v%s'], { stdio: 'inherit', shell: process.platform === 'win32' });
    console.log(`\nNext: add the ${next} notes to CHANGELOG.md if you have not, then:\n  npm run pack:mcpb && npm publish && git push --follow-tags`);
  }
}
