import { afterEach, expect, it } from 'vitest';
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRequire, stripTypeScriptTypes } from 'node:module';
import { runInNewContext } from 'node:vm';

const directories: string[] = [];
afterEach(() =>
  directories
    .splice(0)
    .forEach((path) => rmSync(path, { recursive: true, force: true })),
);

/** Load a generated template's tool callbacks, stubbing only the agent UI SDK. */
async function loadReadHook(name: string, entry: string, cwd: string) {
  let template = readFileSync(
    join(import.meta.dirname, '..', 'templates', name),
    'utf8',
  );
  template = template.replace('__LAT_INVOCATION__', () =>
    JSON.stringify({ command: process.execPath, args: [entry] }),
  );
  template = template.replace('__LAT_VALIDATION__', '"stable"');
  template = template.replace(/^import[\s\S]*?from ["'][^"']+["'];?\s*$/gm, '');
  template = template
    .replace('export default function', 'function register')
    .replace('export const LatPlugin', 'const LatPlugin');
  const hooks: Record<string, any> = {};
  const tool = Object.assign((value: unknown) => value, {
    schema: { string: () => ({}), optional: () => ({}), number: () => ({}) },
  });
  const childProcess = createRequire(import.meta.url)('node:child_process');
  const sandbox = {
    require: createRequire(import.meta.url),
    process,
    tool,
    execFile: childProcess.execFile,
    execFileSync: childProcess.execFileSync,
    Type: {
      Object: () => ({}),
      String: () => ({}),
      Optional: () => ({}),
      Number: () => ({}),
    },
    pi: {
      registerTool() {},
      registerMessageRenderer() {},
      on: (name: string, callback: unknown) => {
        hooks[name] = callback;
      },
    },
  };
  const code = stripTypeScriptTypes(template);
  const pi = name.endsWith('pi-extension.ts');
  if (pi) runInNewContext(code + '\nregister(pi);', sandbox);
  else {
    const plugin = await runInNewContext(
      code + `\nLatPlugin({ directory: ${JSON.stringify(cwd)} });`,
      sandbox,
    );
    hooks['tool.execute.after'] = plugin['tool.execute.after'];
  }
  return async (file: string): Promise<string> => {
    const contents = 'original read';
    if (pi) {
      const result = await hooks.tool_result(
        {
          toolName: 'read',
          input: { path: file, offset: 3, limit: 1 },
          content: [{ type: 'text', text: contents }],
        },
        { cwd, sessionManager: { getSessionId: () => 'fixture' } },
      );
      return result.content
        .map((part: { text: string }) => part.text)
        .join('\n\n');
    }
    const output = { output: contents };
    await hooks['tool.execute.after'](
      {
        tool: 'read',
        sessionID: 'fixture',
        args: { filePath: file, offset: 3, limit: 1 },
      },
      output,
    );
    return output.output;
  };
}

const templates = ['pi-extension.ts', 'opencode-plugin.ts'];
// @lat: [[tests/init#Generated read hooks preserve the original tool result]]
it('appends advice to the original read output in both workflows for Pi and OpenCode', async () => {
  const cwd = mkdtempSync(join(tmpdir(), 'lat agent read '));
  directories.push(cwd);
  const entry = join(cwd, 'echo.cjs');
  writeFileSync(
    entry,
    'process.stdout.write(JSON.stringify(process.argv.slice(2)))',
  );
  const file = join(cwd, 'feature.ts');
  const expected = [
    'read-review-advice',
    JSON.stringify({
      filePath: file,
      firstLine: 3,
      lineCount: 1,
      cwd,
      sessionId: 'fixture',
    }),
  ];
  for (const name of [
    ...templates,
    ...templates.map((name) => `experimental/${name}`),
  ]) {
    const read = await loadReadHook(name, entry, cwd);
    const output = await read(file);
    expect(output).toBe(`original read\n\n${JSON.stringify(expected)}`);
  }
});
