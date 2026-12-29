import { parse } from 'jsonc-parser';
import { describe, it, expect } from 'vitest';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { writeInitMeta } from '@plebeiantech/lat.md-core/init-version';
import {
  antigravityHooksTemplate,
  mergeAntigravityHooks,
  setupAntigravity,
  syncUnselectedAntigravity,
  syncGeminiReadHook,
} from '../src/fork/antigravity-init.js';

describe('antigravity init', () => {
  describe('antigravityHooksTemplate', () => {
    it('generates hooks JSON with all 4 lifecycle events and tool matchers', () => {
      const template = antigravityHooksTemplate('lat');
      const parsed = JSON.parse(template);

      expect(parsed['lat-md']).toBeDefined();
      expect(parsed['lat-md'].PreInvocation).toHaveLength(1);
      expect(parsed['lat-md'].PreInvocation[0].command).toBe(
        'lat hook antigravity PreInvocation',
      );

      expect(parsed['lat-md'].PreToolUse).toHaveLength(1);
      expect(parsed['lat-md'].PreToolUse[0].matcher).toBe(
        'replace_file_content|write_to_file',
      );
      expect(parsed['lat-md'].PreToolUse[0].hooks[0].command).toBe(
        'lat hook antigravity PreToolUse',
      );

      expect(parsed['lat-md'].PostToolUse).toHaveLength(2);
      expect(parsed['lat-md'].PostToolUse[0].matcher).toBe(
        'replace_file_content|write_to_file',
      );
      expect(parsed['lat-md'].PostToolUse[0].hooks[0].command).toBe(
        'lat hook antigravity PostToolUse',
      );
      expect(parsed['lat-md'].PostToolUse[1].matcher).toBe(
        '^(?:read_file|view_file)$',
      );

      expect(parsed['lat-md'].Stop).toHaveLength(1);
      expect(parsed['lat-md'].Stop[0].command).toBe(
        'lat hook antigravity Stop',
      );
    });

    it('omits Stop when includeStop is false while keeping the other lifecycle hooks', () => {
      const template = antigravityHooksTemplate('lat', false);
      const parsed = JSON.parse(template);

      expect(parsed['lat-md'].PreInvocation).toHaveLength(1);
      expect(parsed['lat-md'].PreToolUse).toHaveLength(1);
      expect(parsed['lat-md'].PostToolUse).toHaveLength(2);
      expect(parsed['lat-md'].Stop).toBeUndefined();
    });
  });

  describe('mergeAntigravityHooks', () => {
    it('preserves existing third party hooks in hooks.json', () => {
      const existing = JSON.stringify({
        'my-custom-linter': {
          PreToolUse: [{ type: 'command', command: 'run-linter' }],
        },
      });

      const merged = mergeAntigravityHooks(existing, 'lat');
      const parsed = JSON.parse(merged);

      expect(parsed['my-custom-linter']).toBeDefined();
      expect(parsed['lat-md']).toBeDefined();
      expect(parsed['lat-md'].PreInvocation).toHaveLength(1);
    });

    it('handles null or corrupted existing content gracefully', () => {
      const merged = mergeAntigravityHooks('invalid-json', 'lat');
      const parsed = JSON.parse(merged);
      expect(parsed['lat-md']).toBeDefined();
    });

    it('handles JSONC with comments and trailing commas', () => {
      const jsonc = `{\n  // Line comment\n  "my-tool": {\n    /* Block comment */\n    "PreToolUse": [],\n  },\n}`;
      const merged = mergeAntigravityHooks(jsonc, 'lat');
      const parsed = JSON.parse(merged);
      expect(parsed['my-tool']).toBeDefined();
      expect(parsed['lat-md']).toBeDefined();
    });

    it('preserves URLs, globs, and comma-brace sequences inside strings when stripping JSONC', () => {
      const jsonc = `{
  // External hook config
  "third-party": {
    /* Keep string literals intact */
    "PreToolUse": [
      { "type": "command", "command": "curl -s https://example.com/hook", },
      { "type": "command", "command": "lint src/**/*.ts", },
      { "type": "command", "command": "echo \\"payload,}\\"", },
    ],
  },
}`;
      const merged = mergeAntigravityHooks(jsonc, 'lat');
      const parsed = JSON.parse(merged);
      expect(parsed['third-party'].PreToolUse).toEqual([
        { type: 'command', command: 'curl -s https://example.com/hook' },
        { type: 'command', command: 'lint src/**/*.ts' },
        { type: 'command', command: 'echo "payload,}"' },
      ]);
      expect(parsed['lat-md']).toBeDefined();
    });

    it('handles literal null string gracefully without throwing', () => {
      const merged = mergeAntigravityHooks('null', 'lat');
      const parsed = JSON.parse(merged);
      expect(parsed['lat-md']).toBeDefined();
    });

    it('removes Stop when includeStop is false while preserving other hooks and third-party keys', () => {
      const existing = JSON.stringify({
        'my-custom-linter': {
          Stop: [{ type: 'command', command: 'lint-stop' }],
        },
        'lat-md': JSON.parse(antigravityHooksTemplate('lat', true))['lat-md'],
      });

      const withoutStop = mergeAntigravityHooks(existing, 'lat', false);
      const parsed = JSON.parse(withoutStop);

      expect(parsed['my-custom-linter']).toEqual({
        Stop: [{ type: 'command', command: 'lint-stop' }],
      });
      expect(parsed['lat-md'].PreInvocation).toHaveLength(1);
      expect(parsed['lat-md'].PreToolUse).toHaveLength(1);
      expect(parsed['lat-md'].PostToolUse).toHaveLength(2);
      expect(parsed['lat-md'].Stop).toBeUndefined();

      const restored = JSON.parse(
        mergeAntigravityHooks(withoutStop, 'lat', true),
      );
      expect(restored['lat-md'].Stop).toHaveLength(1);
    });
  });

  it.each([
    undefined,
    'npx lat.md@latest',
    '/home/test/.local/share/mise/installs/npm-plebeiantech-lat-md/0.13.15-fork.1/node_modules/.bin/lat',
    '/home/test/.local/share/mise/installs/npm-plebeiantech-lat-md/1.0.0/node_modules/.bin/lat',
    '/usr/bin/node /old/node_modules/@plebeiantech/lat.md/dist/src/cli/index.js',
  ])(
    'preserves JSONC and custom hooks across command switches (legacy %s)',
    (legacy) => {
      const root = mkdtempSync(join(tmpdir(), 'lat-gemini-'));
      try {
        mkdirSync(join(root, '.gemini'));
        const path = join(root, '.gemini/settings.json');
        const custom = [
          {
            matcher: '^read_file$',
            hooks: [
              {
                type: 'command',
                command: '/custom/node_modules/.bin/lat hook gemini AfterTool',
              },
            ],
          },
          {
            matcher: '^read_file$',
            hooks: [
              { type: 'command', command: 'wrap lat hook gemini AfterTool' },
            ],
          },
          {
            matcher: 'other',
            hooks: [{ type: 'command', command: 'lat hook gemini AfterTool' }],
          },
          {
            matcher: '^read_file$',
            hooks: [
              {
                type: 'command',
                command: 'lat hook gemini AfterTool',
                timeout: 500,
              },
            ],
          },
        ];
        writeFileSync(
          path,
          `{
        // user preference
        "theme":"light",
        "hooks":{"AfterTool":[
          ${legacy ? `{"matcher":"^read_file$","hooks":[{"type":"command", /* generated */ "command":"${legacy} hook gemini AfterTool"}]},` : ''}
          ${custom.map((entry) => JSON.stringify(entry)).join(',')}, // keep wrappers
        ]},
      }`,
        );
        for (const bin of ['lat', 'npx @plebeiantech/lat.md@latest']) {
          syncGeminiReadHook(root, bin);
          const raw = readFileSync(path, 'utf8');
          expect(raw).toContain('// user preference');
          expect(raw).toContain('// keep wrappers');
          if (legacy) expect(raw).toContain('/* generated */');
          const own = {
            matcher: '^read_file$',
            hooks: [
              {
                type: 'command',
                name: 'lat-md-read-advice',
                command: bin + ' hook gemini AfterTool',
              },
            ],
          };
          expect(parse(raw)).toEqual({
            theme: 'light',
            hooks: { AfterTool: legacy ? [own, ...custom] : [...custom, own] },
          });
          syncGeminiReadHook(root, bin);
          expect(readFileSync(path, 'utf8')).toBe(raw);
        }
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    },
  );

  describe('setupAntigravity', () => {
    it('scaffolds GEMINI.md, .agents/hooks.json, skills, and .mcp.json', async () => {
      const root = mkdtempSync(join(tmpdir(), 'lat-agy-init-'));
      const latDir = join(root, 'lat.md');
      mkdirSync(latDir, { recursive: true });

      const gitignored: string[] = [];
      const mcpConfigs: Record<string, unknown> = {};
      const geminiPath = join(root, '.gemini', 'settings.json');
      mkdirSync(join(root, '.gemini'));
      writeFileSync(
        geminiPath,
        JSON.stringify({
          hooks: {
            AfterTool: [
              {
                matcher: 'other',
                hooks: [{ type: 'command', command: 'my-hook' }],
              },
            ],
          },
        }),
      );

      try {
        const hashes: Record<string, string> = {};
        await setupAntigravity({
          root,
          latDir,
          template: '# Instructions\n',
          hashes,
          ask: async () => true,
          style: 'global',
          latBin: 'lat',
          appendTemplateSection: async (_root, _latDir, relPath, content) => {
            const { writeFileSync, mkdirSync } = await import('node:fs');
            const abs = join(root, relPath);
            mkdirSync(join(abs, '..'), { recursive: true });
            writeFileSync(abs, content);
            return 'hash-template';
          },
          writeTemplateFile: async (_root, _latDir, relPath, content) => {
            const { writeFileSync, mkdirSync } = await import('node:fs');
            const abs = join(root, relPath);
            mkdirSync(join(abs, '..'), { recursive: true });
            writeFileSync(abs, content);
            return 'hash-written';
          },
          ensureGitignored: (_root, entry) => {
            gitignored.push(entry);
          },
          hasMcpServer: () => false,
          addMcpServer: (...args: unknown[]) => {
            const key =
              args.length >= 3 ? (args[2] as string) : (args[1] as string);
            mcpConfigs[key] = { command: 'lat', args: ['mcp'] };
          },
        });

        const gemini = JSON.parse(readFileSync(geminiPath, 'utf8'));
        expect(gemini.hooks.AfterTool).toEqual([
          {
            matcher: 'other',
            hooks: [{ type: 'command', command: 'my-hook' }],
          },
          {
            matcher: '^read_file$',
            hooks: [
              {
                type: 'command',
                name: 'lat-md-read-advice',
                command: 'lat hook gemini AfterTool',
              },
            ],
          },
        ]);

        expect(existsSync(join(root, 'GEMINI.md'))).toBe(true);
        expect(existsSync(join(root, '.agents', 'hooks.json'))).toBe(true);
        expect(
          existsSync(join(root, '.agents', 'skills', 'lat-md', 'SKILL.md')),
        ).toBe(true);
        expect(
          existsSync(
            join(root, '.agents', 'skills', 'lat-md-conventions', 'SKILL.md'),
          ),
        ).toBe(true);

        const hooks = JSON.parse(
          readFileSync(join(root, '.agents', 'hooks.json'), 'utf-8'),
        );
        expect(hooks['lat-md']).toBeDefined();
        expect(hooks['lat-md'].Stop).toHaveLength(1);

        expect(gitignored).toContain('.gemini');
        expect(gitignored).toContain('.mcp.json');
        expect(mcpConfigs.mcpServers).toBeDefined();
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });

    it('omits Stop in .agents/hooks.json when includeStop is false', async () => {
      const root = mkdtempSync(join(tmpdir(), 'lat-agy-init-nostop-'));
      const latDir = join(root, 'lat.md');
      mkdirSync(latDir, { recursive: true });
      mkdirSync(join(root, '.agents'), { recursive: true });
      writeFileSync(
        join(root, '.agents', 'hooks.json'),
        JSON.stringify({
          'third-party': { PreToolUse: [] },
          'lat-md': JSON.parse(antigravityHooksTemplate('lat', true))['lat-md'],
        }),
      );

      try {
        const hashes: Record<string, string> = {};
        await setupAntigravity({
          root,
          latDir,
          template: '# Instructions\n',
          hashes,
          ask: async () => true,
          style: 'global',
          latBin: 'lat',
          includeStop: false,
          appendTemplateSection: async (_root, _latDir, relPath, content) => {
            const abs = join(root, relPath);
            mkdirSync(join(abs, '..'), { recursive: true });
            writeFileSync(abs, content);
            return 'hash-template';
          },
          writeTemplateFile: async (_root, _latDir, relPath, content) => {
            const abs = join(root, relPath);
            mkdirSync(join(abs, '..'), { recursive: true });
            writeFileSync(abs, content);
            return 'hash-written';
          },
          ensureGitignored: () => {},
          hasMcpServer: () => true,
          addMcpServer: () => {},
        });

        const hooks = JSON.parse(
          readFileSync(join(root, '.agents', 'hooks.json'), 'utf-8'),
        );
        expect(hooks['third-party']).toEqual({ PreToolUse: [] });
        expect(hooks['lat-md'].PreInvocation).toHaveLength(1);
        expect(hooks['lat-md'].PreToolUse).toHaveLength(1);
        expect(
          hooks['lat-md'].PostToolUse.map(
            ({ matcher }: { matcher: string }) => matcher,
          ),
        ).toEqual([
          'replace_file_content|write_to_file',
          '^(?:read_file|view_file)$',
        ]);
        expect(hooks['lat-md'].Stop).toBeUndefined();
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });
  });

  describe('syncUnselectedAntigravity', () => {
    it('refreshes installed .agents/hooks.json and GEMINI.md when workflow changes', async () => {
      const root = mkdtempSync(join(tmpdir(), 'lat-agy-sync-'));
      const latDir = join(root, 'lat.md');
      mkdirSync(latDir, { recursive: true });
      mkdirSync(join(root, '.agents'), { recursive: true });
      writeFileSync(
        join(root, '.agents', 'hooks.json'),
        JSON.stringify({
          'custom-tool': { Stop: [{ type: 'command', command: 'custom' }] },
          'lat-md': JSON.parse(antigravityHooksTemplate('lat', true))['lat-md'],
        }),
      );
      writeFileSync(
        join(root, 'GEMINI.md'),
        '%% lat:begin %%\n# Old instructions\n%% lat:end %%\n',
      );

      try {
        const hashes: Record<string, string> = {};
        const appended: Array<{ relPath: string; template: string }> = [];
        await syncUnselectedAntigravity({
          root,
          latDir,
          template: '# Commit-hook instructions\n',
          hashes,
          ask: async () => true,
          latBin: 'lat',
          includeStop: false,
          appendTemplateSection: async (_root, _latDir, relPath, template) => {
            appended.push({ relPath, template });
            writeFileSync(
              join(root, relPath),
              `%% lat:begin %%\n${template}%% lat:end %%\n`,
            );
            return 'gemini-hash';
          },
        });

        const hooks = JSON.parse(
          readFileSync(join(root, '.agents', 'hooks.json'), 'utf-8'),
        );
        expect(hooks['custom-tool']).toEqual({
          Stop: [{ type: 'command', command: 'custom' }],
        });
        expect(hooks['lat-md'].Stop).toBeUndefined();
        expect(hooks['lat-md'].PreInvocation).toHaveLength(1);
        expect(hashes['.agents/hooks.json']).toBeTruthy();
        expect(hashes['GEMINI.md']).toBe('gemini-hash');
        expect(appended).toEqual([
          { relPath: 'GEMINI.md', template: '# Commit-hook instructions\n' },
        ]);

        await syncUnselectedAntigravity({
          root,
          latDir,
          template: '# Stable instructions\n',
          hashes,
          ask: async () => true,
          latBin: 'lat',
          includeStop: true,
          appendTemplateSection: async (_root, _latDir, relPath, template) => {
            writeFileSync(join(root, relPath), template);
            return 'gemini-hash-2';
          },
        });

        const restored = JSON.parse(
          readFileSync(join(root, '.agents', 'hooks.json'), 'utf-8'),
        );
        expect(restored['lat-md'].Stop).toHaveLength(1);
        expect(hashes['GEMINI.md']).toBe('gemini-hash-2');
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });

    it('leaves third-party hooks untouched and skips missing Antigravity files', async () => {
      const root = mkdtempSync(join(tmpdir(), 'lat-agy-sync-skip-'));
      const latDir = join(root, 'lat.md');
      mkdirSync(latDir, { recursive: true });
      mkdirSync(join(root, '.agents'), { recursive: true });
      const original = JSON.stringify({
        'custom-tool': { Stop: [{ type: 'command', command: 'custom' }] },
      });
      writeFileSync(join(root, '.agents', 'hooks.json'), original);

      try {
        const hashes: Record<string, string> = {};
        let appendCalled = false;
        await syncUnselectedAntigravity({
          root,
          latDir,
          template: '# Instructions\n',
          hashes,
          ask: async () => true,
          latBin: 'lat',
          includeStop: false,
          appendTemplateSection: async () => {
            appendCalled = true;
            return 'unexpected';
          },
        });

        expect(readFileSync(join(root, '.agents', 'hooks.json'), 'utf-8')).toBe(
          original,
        );
        expect(existsSync(join(root, 'GEMINI.md'))).toBe(false);
        expect(appendCalled).toBe(false);
        expect(hashes).toEqual({});
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });

    it('syncs JSONC .agents/hooks.json containing URLs, globs, and comma-brace strings without losing third-party hooks', async () => {
      const root = mkdtempSync(join(tmpdir(), 'lat-agy-sync-jsonc-'));
      const latDir = join(root, 'lat.md');
      mkdirSync(latDir, { recursive: true });
      mkdirSync(join(root, '.agents'), { recursive: true });
      const latHooksJson = JSON.stringify(
        JSON.parse(antigravityHooksTemplate('lat', true))['lat-md'],
      );
      const jsonc = `{
  // Third-party hooks with tricky string literals
  "third-party": {
    /* Glob and URL commands */
    "PreToolUse": [
      { "type": "command", "command": "curl https://example.com/hook", },
      { "type": "command", "command": "eslint src/**/*.ts", },
      { "type": "command", "command": "printf 'a,}'", },
    ],
  },
  "lat-md": ${latHooksJson},
}`;
      writeFileSync(join(root, '.agents', 'hooks.json'), jsonc);

      try {
        const hashes: Record<string, string> = {};
        await syncUnselectedAntigravity({
          root,
          latDir,
          template: '# Instructions\n',
          hashes,
          ask: async () => true,
          latBin: 'lat',
          includeStop: false,
          appendTemplateSection: async () => null,
        });

        const synced = JSON.parse(
          readFileSync(join(root, '.agents', 'hooks.json'), 'utf-8'),
        );
        expect(synced['third-party'].PreToolUse).toEqual([
          { type: 'command', command: 'curl https://example.com/hook' },
          { type: 'command', command: 'eslint src/**/*.ts' },
          { type: 'command', command: "printf 'a,}'" },
        ]);
        expect(synced['lat-md'].PreInvocation).toHaveLength(1);
        expect(synced['lat-md'].Stop).toBeUndefined();
        expect(hashes['.agents/hooks.json']).toBeTruthy();
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });

    it('leaves unrelated user-authored GEMINI.md untouched while refreshing Lat-managed GEMINI.md', async () => {
      const root = mkdtempSync(join(tmpdir(), 'lat-agy-sync-gemini-guard-'));
      const latDir = join(root, 'lat.md');
      mkdirSync(latDir, { recursive: true });

      try {
        // 1. Unrelated user-authored GEMINI.md (no marker, no recorded hash)
        const userContent = '# My Gemini notes\n\nDo not overwrite.\n';
        writeFileSync(join(root, 'GEMINI.md'), userContent);
        const hashesUntouched: Record<string, string> = {};
        let appendCalls = 0;
        await syncUnselectedAntigravity({
          root,
          latDir,
          template: '# Lat instructions\n',
          hashes: hashesUntouched,
          ask: async () => true,
          latBin: 'lat',
          includeStop: false,
          appendTemplateSection: async () => {
            appendCalls++;
            return 'unexpected-hash';
          },
        });
        expect(appendCalls).toBe(0);
        expect(readFileSync(join(root, 'GEMINI.md'), 'utf-8')).toBe(
          userContent,
        );
        expect(hashesUntouched['GEMINI.md']).toBeUndefined();

        // 2. GEMINI.md with %% lat:begin %% marker (no recorded hash)
        writeFileSync(
          join(root, 'GEMINI.md'),
          '%% lat:begin %%\n# Old Lat\n%% lat:end %%\n',
        );
        const hashesMarker: Record<string, string> = {};
        await syncUnselectedAntigravity({
          root,
          latDir,
          template: '# Updated Lat\n',
          hashes: hashesMarker,
          ask: async () => true,
          latBin: 'lat',
          includeStop: false,
          appendTemplateSection: async (_root, _latDir, relPath, template) => {
            appendCalls++;
            writeFileSync(join(root, relPath), template);
            return 'marker-hash';
          },
        });
        expect(appendCalls).toBe(1);
        expect(hashesMarker['GEMINI.md']).toBe('marker-hash');

        // 3. GEMINI.md with stored hash in lat_init.json (even without marker)
        writeFileSync(
          join(root, 'GEMINI.md'),
          '# Legacy Lat without markers\n',
        );
        writeInitMeta(latDir, { 'GEMINI.md': 'stored-hash' });
        const hashesStored: Record<string, string> = {};
        await syncUnselectedAntigravity({
          root,
          latDir,
          template: '# Refreshed Lat\n',
          hashes: hashesStored,
          ask: async () => true,
          latBin: 'lat',
          includeStop: false,
          appendTemplateSection: async (_root, _latDir, relPath, template) => {
            appendCalls++;
            writeFileSync(join(root, relPath), template);
            return 'refreshed-hash';
          },
        });
        expect(appendCalls).toBe(2);
        expect(hashesStored['GEMINI.md']).toBe('refreshed-hash');
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });

    it('rejects external symlinks and preserves in-project symlinks', async () => {
      const root = mkdtempSync(join(tmpdir(), 'lat-agy-sync-symlink-'));
      const outside = mkdtempSync(join(tmpdir(), 'lat-agy-outside-'));
      const latDir = join(root, 'lat.md');
      mkdirSync(latDir, { recursive: true });
      mkdirSync(join(root, '.agents'), { recursive: true });

      try {
        const victim = join(outside, 'victim.json');
        writeFileSync(victim, 'unchanged');
        symlinkSync(victim, join(root, '.agents', 'hooks.json'));

        await expect(
          syncUnselectedAntigravity({
            root,
            latDir,
            template: '# Instructions\n',
            hashes: {},
            ask: async () => true,
            latBin: 'lat',
            includeStop: false,
            appendTemplateSection: async () => null,
          }),
        ).rejects.toThrow('Unsafe initialization path');
        expect(readFileSync(victim, 'utf-8')).toBe('unchanged');

        rmSync(join(root, '.agents', 'hooks.json'));
        const localTarget = join(root, 'shared-hooks.json');
        writeFileSync(localTarget, antigravityHooksTemplate('lat', true));
        symlinkSync(localTarget, join(root, '.agents', 'hooks.json'));

        await syncUnselectedAntigravity({
          root,
          latDir,
          template: '# Instructions\n',
          hashes: {},
          ask: async () => true,
          latBin: 'lat',
          includeStop: false,
          appendTemplateSection: async () => null,
        });

        expect(
          lstatSync(join(root, '.agents', 'hooks.json')).isSymbolicLink(),
        ).toBe(true);
        const updated = JSON.parse(readFileSync(localTarget, 'utf-8'));
        expect(updated['lat-md'].Stop).toBeUndefined();
      } finally {
        rmSync(root, { recursive: true, force: true });
        rmSync(outside, { recursive: true, force: true });
      }
    });
  });
});
