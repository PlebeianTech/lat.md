import { execFileSync } from 'node:child_process';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, it, expect } from 'vitest';
import { syncLatHooks } from '../src/cli/init.js';

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'gliary-install-'));
  for (const dir of ['.claude', '.codex', 'lat.md']) mkdirSync(join(root, dir));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

type Entries = { matcher?: string; hooks: { command: string }[] }[];
function forTool(entries: Entries = [], tool: string) {
  return entries
    .filter((entry) => new RegExp(entry.matcher ?? '.*').test(tool))
    .flatMap((entry) => entry.hooks.map((h) => h.command));
}

it.each(['claude', 'codex'] as const)(
  'installs %s once and preserves other hooks on upgrade and opt-out',
  (agent) => {
    const file = join(
      root,
      agent === 'claude' ? '.claude/settings.json' : '.codex/hooks.json',
    );
    const load = () => JSON.parse(readFileSync(file, 'utf8')).hooks;
    const install = (stop: boolean) =>
      syncLatHooks(file, 'global', agent, root, stop);
    const post = 'lat hook ' + agent + ' PostToolUse';
    const failure = post + 'Failure';
    install(true);
    const initial = load();
    expect(forTool(initial.PostToolUse, 'Read')).toEqual([post]);
    expect(forTool(initial.PostToolUse, 'Edit')).toEqual([post]);
    expect(forTool(initial.PostToolUse, 'Bash')).toEqual(
      agent === 'claude' ? [post] : [],
    );
    expect(forTool(initial.PostToolUseFailure, 'Bash')).toEqual(
      agent === 'claude' ? [failure] : [],
    );
    expect(forTool(initial.PostToolUseFailure, 'Edit')).toEqual([]);
    expect(initial.Stop).toHaveLength(1);
    const user = { type: 'command', command: 'user_hook' };
    const mixed = {
      matcher: '^Bash$',
      hooks: [
        user,
        {
          type: 'command',
          command: 'npx lat.md@latest hook ' + agent + ' PostToolUse',
        },
      ],
    };
    const hooks = { PostToolUse: [mixed], Stop: [{ hooks: [user] }] };
    writeFileSync(file, JSON.stringify({ hooks }));
    install(false);
    install(false);
    expect(load().Stop).toEqual([{ hooks: [user] }]);
    expect(forTool(load().PostToolUse, 'Bash')).toEqual([
      'user_hook',
      ...(agent === 'claude' ? [post] : []),
    ]);
    expect(forTool(load().PostToolUseFailure, 'Bash')).toEqual(
      agent === 'claude' ? [failure] : [],
    );
    expect(forTool(load().PostToolUse, 'Read')).toEqual([post]);
    expect(forTool(load().PostToolUse, 'Edit')).toEqual([post]);
    expect(load().UserPromptSubmit).toHaveLength(1);
  },
);

it('keeps the index fix exclusive to edits and runs Claude shell hooks once', () => {
  const { hooks } = JSON.parse(readFileSync('hooks/hooks.json', 'utf8'));
  const post =
    'sh "${CLAUDE_PLUGIN_ROOT}/hooks/lat-guard.sh" hook claude PostToolUse';
  expect(forTool(hooks.PostToolUse, 'Edit')).toEqual([
    post,
    expect.stringContaining('check index --fix'),
  ]);
  expect(forTool(hooks.PostToolUse, 'Read')).toEqual([post]);
  expect(forTool(hooks.PostToolUse, 'Bash')).toEqual([post]);
  expect(forTool(hooks.PostToolUseFailure, 'Bash')).toEqual([post + 'Failure']);
  expect(forTool(hooks.PostToolUseFailure, 'Write')).toEqual([]);
});

const unrelated = ['my-audit', 'echo lat'];
const launchers = [
  'lat',
  'npx lat.md@latest',
  'npx @plebeiantech/lat.md@latest',
  '/opt/bin/lat',
  '"/opt/node bin/node" "/old project/dist/src/cli/index.js"',
  '/bin/node --import tsx /old/src/cli/index.ts',
];

it.each(['PostToolUse', 'PostToolUseFailure'])(
  'defers only the project event %s and honors disable',
  (event) => {
    const stub = join(root, 'dist/src/cli');
    mkdirSync(stub, { recursive: true });
    writeFileSync(
      join(stub, 'index.js'),
      'process.stdout.write(process.argv.at(-1))',
    );
    const run = (name: string, disable = '') =>
      execFileSync(
        'sh',
        [resolve('hooks/lat-guard.sh'), 'hook', 'claude', name],
        {
          encoding: 'utf8',
          cwd: root,
          env: {
            ...process.env,
            CLAUDE_PLUGIN_ROOT: root,
            CLAUDE_PROJECT_DIR: root,
            LAT_DISABLE: disable,
          },
        },
      );
    const other =
      event === 'PostToolUse' ? 'PostToolUseFailure' : 'PostToolUse';
    for (const bin of [...unrelated, ...launchers]) {
      const command = bin + ' hook claude ' + event;
      const hooks = { [event]: [{ hooks: [{ type: 'command', command }] }] };
      writeFileSync(
        join(root, '.claude/settings.json'),
        JSON.stringify({ hooks }),
      );
      expect(run(event), bin).toBe(unrelated.includes(bin) ? event : '');
    }
    expect(run(other)).toBe(other);
    expect(run(other, '1')).toBe('');
  },
);

it('preserves unrelated lifecycle commands and upgrades only Lat launchers', () => {
  const file = join(root, '.claude/settings.json');
  const command = (bin: string) => bin + ' hook claude PostToolUseFailure';
  const commands = [...unrelated, ...launchers].map((bin) => ({
    type: 'command',
    command: command(bin),
  }));
  writeFileSync(
    file,
    JSON.stringify({ hooks: { PostToolUseFailure: [{ hooks: commands }] } }),
  );
  syncLatHooks(file, 'global', 'claude', root, false);
  const { hooks } = JSON.parse(readFileSync(file, 'utf8'));
  expect(forTool(hooks.PostToolUseFailure, 'Bash')).toEqual(
    [...unrelated, 'lat'].map(command),
  );
});
