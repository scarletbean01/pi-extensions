// PROTOTYPE ONLY — measures tsc profiles; not a gate, installer, or runtime resolver.
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../../../..');
const pi = process.argv[2] && resolve(process.argv[2]);
if (!pi) throw new Error('usage: node .scratch/factory-alignment/prototypes/typecheck/probe.mjs <packaged-pi-root> [profile ...]');
const tsc = process.env.TSC || 'tsc';
const piFile = name => join(pi, name);
const coding = piFile('packages/coding-agent/dist/index.d.ts');
const tui = piFile('packages/tui/dist/index.d.ts');
const ai = piFile('packages/coding-agent/dist/core/extensions/pi-ai-extension-view.d.ts');
const typebox = piFile('node_modules/typebox/build/index.d.mts');
const typeRoots = [piFile('node_modules/@types')];
for (const path of [coding, tui, ai, typebox, join(typeRoots[0], 'node', 'index.d.ts'), join(typeRoots[0], 'node', 'sqlite.d.ts')]) {
  if (!existsSync(path)) throw new Error(`Missing packaged Pi declaration: ${path}`);
}
const paths = {
  '@mariozechner/pi-coding-agent': [coding], '@earendil-works/pi-coding-agent': [coding],
  '@mariozechner/pi-tui': [tui], '@earendil-works/pi-tui': [tui],
  '@mariozechner/pi-ai': [ai], '@earendil-works/pi-ai': [ai],
  '@sinclair/typebox': [typebox], typebox: [typebox],
};
const core = ['bootstrap.ts', 'coms.ts', 'subagent-widget.ts', 'bootstrap/**/*.ts', 'factory/**/*.ts', 'subagent-widget/**/*.ts'];
const testOnly = ['**/*.test.ts', '**/*.test-helpers.ts', '**/test-support/**', 'bootstrap/run-tests.ts', 'bootstrap/test-harness.ts'];
const profiles = {
  unmapped: { strict: true, paths: {} },
  relaxed: { strict: false },
  strict: { strict: true },
  strictLibs: { strict: true, skipLibCheck: false },
  erasable: { strict: true, erasableSyntaxOnly: true },
  nodeNext: { strict: true, module: 'NodeNext', moduleResolution: 'NodeNext' },
  verification: { strict: true },
  includingTests: { strict: true },
};
const choices = process.argv.slice(3);
const scratch = mkdtempSync(join(tmpdir(), 'factory-tsc-probe-'));
const config = join(scratch, 'tsconfig.json');
try {
  const version = spawnSync(tsc, ['--version'], { encoding: 'utf8' });
  if (version.error || version.status !== 0) throw version.error ?? Error(`tsc --version exited ${version.status}`);
  const nodeTypes = JSON.parse(readFileSync(join(typeRoots[0], 'node', 'package.json'), 'utf8')).version;
  const piVersion = JSON.parse(readFileSync(piFile('packages/coding-agent/package.json'), 'utf8')).version;
  console.log(`Node ${process.version}; TypeScript ${version.stdout.trim().replace(/^Version /, '')}; Pi ${piVersion}; @types/node ${nodeTypes}`);
  for (const name of choices.length ? choices : Object.keys(profiles)) {
    if (!(name in profiles)) throw new Error(`Unknown profile ${name}`);
    writeFileSync(config, JSON.stringify({
      compilerOptions: {
        target: 'ESNext', module: 'ESNext', moduleResolution: 'Bundler',
        noEmit: true, allowImportingTsExtensions: true, skipLibCheck: true,
        types: ['node'], typeRoots, paths, ...profiles[name],
      },
      include: (name === 'verification' ? ['bootstrap/verification.ts'] : core).map(file => join(root, file)),
      exclude: (name === 'includingTests' ? [] : testOnly).map(file => join(root, file)),
    }));
    const start = performance.now();
    const result = spawnSync(tsc, ['--project', config, '--pretty', 'false'], { cwd: root, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
    if (result.error || result.signal) throw result.error ?? Error(`tsc killed by ${result.signal}`);
    const output = `${result.stdout}${result.stderr}`.replaceAll(root + '/', '').split(scratch).join('<temp>');
    const all = output.split('\n').filter(line => /error TS\d+:/.test(line));
    const counts = Object.entries(all.reduce((totals, line) => {
      const group = line.match(/^(.+?)\(\d+,\d+\):/)?.[1] ?? '(config)';
      totals[group] = (totals[group] ?? 0) + 1;
      return totals;
    }, {})).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
    console.log(`\n=== ${name}: ${all.length} diagnostics in ${counts.length} files/groups; exit ${result.status}; ${((performance.now() - start) / 1000).toFixed(2)}s ===`);
    console.log(`Top counts: ${counts.slice(0, 10).map(([file, count]) => `${file}=${count}`).join(', ') || '(none)'}`);
    console.log(output.trimEnd());
  }
} finally {
  rmSync(scratch, { recursive: true, force: true });
}
