import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, expect, it } from 'vitest';
import { rmDirBestEffort } from './util.js';

const cli = fileURLToPath(new URL('../src/cli/index.ts', import.meta.url));
const provider = fileURLToPath(
  new URL('./fixtures/callers-provider.cjs', import.meta.url),
);
const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmDirBestEffort(root);
});

function write(root: string, path: string, content: string): void {
  const file = join(root, path);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, content);
}

function project(): string {
  const root = mkdtempSync(join(tmpdir(), 'lat-review-test-'));
  roots.push(root);
  write(
    root,
    'lat.md/rules.md',
    '# Rules\n\nPreserve the existing default. The choice is x | y. See [[./src/prefs.ts#Preferences#load]].\n',
  );
  write(
    root,
    'lat.md/tests/prefs.md',
    '# Defaults\n\nCovers empty preferences via [[rules#Rules]].\n',
  );
  write(
    root,
    'lat.md/caller.md',
    '# Caller\n\nKeep [[./src/start.ts#start]] resilient.\n',
  );
  write(
    root,
    'src/prefs.ts',
    'export class Preferences {\n  // @lat: [[rules#Rules]]\n  load() { return {}; }\n}\nexport function clean() {}\n',
  );
  write(root, 'src/start.ts', 'export function start() {}\n');
  return root;
}

function run(root: string, symbol: string, ...flags: string[]) {
  return spawnSync(
    process.execPath,
    ['--import', 'tsx', cli, '--dir', root, 'review', symbol, ...flags],
    {
      cwd: fileURLToPath(new URL('..', import.meta.url)),
      encoding: 'utf8',
      env: { ...process.env, XDG_CONFIG_HOME: join(root, 'config') },
    },
  );
}

function configure(root: string, response: unknown): string {
  const request = join(root, 'request.json');
  write(
    root,
    'config/lat/config.json',
    JSON.stringify({
      knowledge_stores: [
        {
          name: 'fixture',
          label: 'Fixture',
          operations: ['callers'],
          command: [
            process.execPath,
            provider,
            request,
            JSON.stringify(response),
            '0',
          ],
        },
      ],
    }),
  );
  return request;
}

const target = 'src/prefs.ts#Preferences#load';

// @lat: [[fork-review#Review CLI#Reports distinct authored evidence and linked specs]]
it('deduplicates rules with two authored links and finds a spec through the rule', () => {
  const result = run(project(), './' + target);
  expect(result.status, result.stderr).toBe(0);
  expect(result.stdout).toContain('untrusted repository content');
  expect(result.stdout).toContain(
    '"Preserve the existing default. The choice is x / y.',
  );
  expect(result.stdout).not.toContain('x | y');
  expect(result.stdout).toMatch(/\[wiki link, @lat\].*lat\.md\/rules#Rules/);
  expect(result.stdout).toContain('lat.md/tests/prefs#Defaults');
  expect(result.stdout).toContain('lat.md/tests/prefs.md:1');
  expect(result.stdout.match(/\[\[lat\.md\/rules#Rules\]\]/g)).toHaveLength(1);
});

// @lat: [[fork-review#Review CLI#Looks up callers only on request]]
it('calls a configured provider only on request and reports caller evidence', () => {
  const root = project();
  const request = configure(root, [
    {
      symbol: { file: 'src/prefs.ts', name: 'Preferences#load' },
      callers: [{ file: 'src/start.ts', name: 'start', line: 2 }],
    },
  ]);
  const local = run(root, target);
  expect(local.status, local.stderr).toBe(0);
  expect(local.stdout).not.toContain('Caller');
  expect(() => readFileSync(request)).toThrow();
  const enriched = run(root, target, '--callers');
  expect(enriched.status, enriched.stderr).toBe(0);
  expect(enriched.stdout).toMatch(/\[via caller\].*lat\.md\/caller#Caller/);
  expect(enriched.stdout).toContain('revision unknown');
});

// @lat: [[fork-review#Review CLI#Keeps authored evidence if caller lookup fails]]
it('distinguishes provider failure from an empty response and preserves local evidence', () => {
  const root = project();
  configure(root, []);
  expect(run(root, target, '--callers').stdout).toContain(
    'No callers reported',
  );
  configure(root, {});
  const result = run(root, target, '--callers');
  expect(result.status, result.stderr).toBe(0);
  expect(result.stdout).toContain('Caller lookup unavailable');
  expect(result.stdout).toContain('Preserve the existing default.');
});

// @lat: [[fork-review#Review CLI#Distinguishes invalid symbols from unlinked symbols]]
it('distinguishes a missing symbol from a valid symbol with no links', () => {
  const root = project();
  expect(run(root, 'src/prefs.ts#missing').status).toBe(1);
  const result = run(root, 'src/prefs.ts#clean');
  expect(result.status, result.stderr).toBe(0);
  expect(result.stdout).toContain('No linked project sections or test specs');
});

// @lat: [[fork-review#Review CLI#Bounds the output in UTF-8 bytes]]
it('preserves a complete spec location and reports omitted evidence within 2500 bytes', () => {
  const root = project();
  write(
    root,
    'lat.md/more.md',
    '# More\n\nAdditional notes.\n' +
      Array.from(
        { length: 80 },
        (_, index) =>
          `\n## Note ${index}\n\n${'星🌟'.repeat(50)} [[${target}]].\n`,
      ).join(''),
  );
  const result = run(root, target);
  expect(result.status, result.stderr).toBe(0);
  expect(Buffer.byteLength(result.stdout)).toBeLessThanOrEqual(2500);
  expect(result.stdout).toContain('lat.md/tests/prefs.md:1');
  expect(result.stdout).toMatch(/\d+ more not shown/);
  expect(result.stdout).not.toContain('\uFFFD');
});
