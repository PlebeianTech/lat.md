import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { plainStyler } from '@plebeiantech/lat.md-core/context';
import { collectSymbolEvidence, loadImpactIndex } from '../src/cli/impact.js';
import { afterEach, expect, it, vi } from 'vitest';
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
    // Node 22 writes an experimental node:sqlite warning to the child's stderr.
    [
      '--disable-warning=ExperimentalWarning',
      '--import',
      'tsx',
      cli,
      '--dir',
      root,
      'review',
      symbol,
      ...flags,
    ],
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

// @lat: [[fork-review#Review CLI#Bounds graph traversal]]
it('stops reading referrers at the requested distance', async () => {
  const root = project();
  write(
    root,
    'lat.md/rules.md',
    `# Rules\n\nPreserve the existing default for [[${target}]].\n`,
  );
  const ctx = {
    projectRoot: root,
    latDir: join(root, 'lat.md'),
    mode: 'cli' as const,
    styler: plainStyler,
  };
  const impactIndex = await loadImpactIndex(ctx);
  expect(impactIndex.symbolsByComment.get('code:src/prefs.ts:2')).toEqual([
    `code:${target}`,
  ]);
  const index = await loadImpactIndex(ctx, { joinCommentSymbols: false });
  expect(index.symbolsByComment.size).toBe(0);
  const get = vi.spyOn(index.referrersByNode, 'get');
  await collectSymbolEvidence(index, root, target, 'review');
  expect(get).not.toHaveBeenCalledWith('section:lat.md/tests/prefs#Defaults');
  get.mockClear();
  await collectSymbolEvidence(index, root, target, 'direct');
  expect(get).not.toHaveBeenCalledWith('section:lat.md/rules#Rules');
});

// @lat: [[fork-review#Review CLI#Reports distinct authored evidence and linked specs]]
it('deduplicates rules with two authored links and finds a spec through the rule', () => {
  const root = project();
  write(root, 'lat.md/tests/extra.md', '# Extra\n\nCovers preferences.\n');
  const rules = readFileSync(join(root, 'lat.md/rules.md'), 'utf8');
  write(
    root,
    'lat.md/rules.md',
    rules + '\nSee [[extra#Extra]] and [[prefs#Defaults]].\n',
  );
  const result = run(root, './' + target);
  expect(result.stdout).toContain('lat.md/tests/extra.md:1');
  expect(result.stdout.match(/lat\.md\/tests\/prefs\.md:1/g)).toHaveLength(1);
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

it('rejects ambiguous accessors and omits them from caller evidence', () => {
  const root = project();
  write(
    root,
    'src/start.ts',
    'class App { get start() { return 1; } set start(v:number) {} }',
  );
  write(
    root,
    'lat.md/caller.md',
    '# Caller\n\nSee [[src/start.ts#App#start]].\n',
  );
  const result = run(root, 'src/start.ts#App#start');
  expect(result.status).toBe(1);
  expect(result.stderr).toContain('ambiguous symbol');
  configure(root, [
    {
      symbol: { file: 'src/prefs.ts', name: 'Preferences#load' },
      callers: [{ file: 'src/start.ts', name: 'App#start', line: 1 }],
    },
  ]);
  const review = run(root, target, '--callers');
  expect(review.status, review.stderr).toBe(0);
  expect(review.stdout).toContain('rules#Rules');
  expect(review.stdout).toContain('revision unknown');
  expect(review.stdout).not.toContain('[via caller]');
});

it('reviews a TypeScript overload with a single implementation', () => {
  const root = project();
  write(
    root,
    'src/start.ts',
    'function start(n: number): number;\nfunction start(n: any) { return n; }',
  );
  const result = run(root, 'src/start.ts#start');
  expect(result.status, result.stderr).toBe(0);
  expect(result.stdout).toContain('caller#Caller');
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
  const missing = run(root, 'src/prefs.ts#missing');
  expect(missing.status).toBe(1);
  expect(missing.stderr.trim()).toBe(
    'error: no matching symbol found (expected <file>#<symbol>)',
  );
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

// @lat: [[fork-review#Review CLI#Hints after a focused source read]]
it('hints once for a focused read and stays quiet when the read spans symbols', () => {
  const root = project();
  function read(firstLine: number, lineCount: number) {
    return spawnSync(
      process.execPath,
      [
        '--import',
        'tsx',
        cli,
        'read-review-advice',
        JSON.stringify({
          filePath: 'src/prefs.ts',
          cwd: root,
          firstLine,
          lineCount,
          sessionId: root,
        }),
      ],
      { cwd: fileURLToPath(new URL('..', import.meta.url)), encoding: 'utf8' },
    );
  }
  expect(read(1, 5).stdout).toBe('');
  const focused = read(3, 1);
  expect(focused.status, focused.stderr).toBe(0);
  expect(focused.stdout).toContain(
    'lat review "src/prefs.ts#Preferences#load"',
  );
  expect(read(3, 1).stdout).toBe('');
});

// @lat: [[fork-review#Review CLI#Translates structured reads from CLI hooks]]
it('returns advisory context for the native read hooks and leaves shell calls alone', () => {
  const cwd = project();
  const file = join(cwd, 'src/prefs.ts');
  function hook(agent: string, event: string, payload: object) {
    const result = spawnSync(
      process.execPath,
      ['--import', 'tsx', cli, 'hook', agent, event],
      {
        cwd: fileURLToPath(new URL('..', import.meta.url)),
        input: JSON.stringify({ cwd, session_id: cwd + agent, ...payload }),
        encoding: 'utf8',
      },
    );
    expect(result.status, result.stderr).toBe(0);
    return result.stdout ? JSON.parse(result.stdout) : {};
  }
  const hint = 'lat review "src/prefs.ts#Preferences#load"';
  expect(
    hook('claude', 'PostToolUse', {
      tool_name: 'Read',
      tool_input: { file_path: file, offset: 3, limit: 1 },
    }).hookSpecificOutput.additionalContext,
  ).toContain(hint);
  expect(
    hook('codex', 'PostToolUse', {
      tool_name: 'mcp__filesystem__read_file',
      tool_input: { path: file, offset: 3, limit: 1 },
    }).hookSpecificOutput.additionalContext,
  ).toContain(hint);
  expect(
    hook('codex', 'PostToolUse', {
      session_id: cwd + 'text',
      tool_name: 'mcp__filesystem__read_text_file',
      tool_input: { path: file, head: 3 },
    }).hookSpecificOutput.additionalContext,
  ).toContain(hint);
  expect(
    hook('codex', 'PostToolUse', {
      session_id: cwd + 'other',
      tool_name: 'mcp__filesystem__read_text_file_metadata',
      tool_input: { path: file, head: 3 },
    }),
  ).toEqual({});
  expect(
    hook('codex', 'PostToolUse', {
      tool_name: 'Bash',
      tool_input: { command: 'cat src/prefs.ts' },
    }),
  ).toEqual({});
  expect(
    hook('antigravity', 'PostToolUse', {
      conversationId: cwd,
      toolCall: {
        name: 'read_file',
        args: { Path: file, StartLine: 3, EndLine: 3 },
      },
      result: 'original read output',
    }).overwriteResult,
  ).toMatch(/^original read output\n\n.*lat review/);
  for (const [range, expected] of [
    [{ offset: 2, limit: 1 }, hint],
    [{ start_line: 3, end_line: 3 }, hint],
    [{ end_line: 3 }, hint],
    [{ start_line: 5 }, 'lat review "src/prefs.ts#clean"'],
  ] as const) {
    expect(
      hook('gemini', 'AfterTool', {
        session_id: cwd + JSON.stringify(range),
        tool_name: 'read_file',
        tool_input: { file_path: file, ...range },
      }).hookSpecificOutput.additionalContext,
    ).toContain(expected);
  }
});
