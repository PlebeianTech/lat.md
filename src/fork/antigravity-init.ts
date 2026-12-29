import { readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { applyEdits, modify, parse, type ParseError } from 'jsonc-parser';
import { NPX_PACKAGE, resolveLatBin } from '../cli/agent-invocation.js';
import { styleText } from 'node:util';
import {
  contentHash,
  readFileHash,
} from '@plebeiantech/lat.md-core/init-version';
import {
  projectWritePath,
  writeProjectFile,
} from '@plebeiantech/lat.md-core/project-write';
import { readSkillTemplate } from '../cli/gen.js';
import {
  readForkConventions,
  SKILL_FRONTMATTER,
} from '../cli/fork-instructions.js';

function parseAntigravityHooksJson(
  raw: string,
): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    try {
      const withoutComments = raw.replace(
        /"(?:\\.|[^"\\])*"|\/\*[\s\S]*?\*\/|\/\/[^\r\n]*/g,
        (match) => (match.startsWith('"') ? match : ''),
      );
      const stripped = withoutComments.replace(
        /"(?:\\.|[^"\\])*"|,\s*(?=[}\]])/g,
        (match) => (match.startsWith('"') ? match : ''),
      );
      const parsed = JSON.parse(stripped);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      return null;
    }
  }
  return null;
}

export function antigravityHooksTemplate(
  latBin: string,
  includeStop = true,
): string {
  const latHooks: Record<string, unknown> = {
    PreInvocation: [
      {
        type: 'command',
        command: `${latBin} hook antigravity PreInvocation`,
      },
    ],
    PreToolUse: [
      {
        matcher: 'replace_file_content|write_to_file',
        hooks: [
          {
            type: 'command',
            command: `${latBin} hook antigravity PreToolUse`,
          },
        ],
      },
    ],
    PostToolUse: [
      {
        matcher: 'replace_file_content|write_to_file',
        hooks: [
          {
            type: 'command',
            command: `${latBin} hook antigravity PostToolUse`,
          },
        ],
      },
      {
        matcher: '^(?:read_file|view_file)$',
        hooks: [
          {
            type: 'command',
            command: `${latBin} hook antigravity PostToolUse`,
          },
        ],
      },
    ],
  };
  if (includeStop) {
    latHooks.Stop = [
      {
        type: 'command',
        command: `${latBin} hook antigravity Stop`,
      },
    ];
  }
  return JSON.stringify({ 'lat-md': latHooks }, null, 2) + '\n';
}

export function mergeAntigravityHooks(
  existingRaw: string | null,
  latBin: string,
  includeStop = true,
): string {
  const config =
    (existingRaw ? parseAntigravityHooksJson(existingRaw) : null) ?? {};
  const template = JSON.parse(antigravityHooksTemplate(latBin, includeStop));
  config['lat-md'] = template['lat-md'];
  return JSON.stringify(config, null, 2) + '\n';
}

export type SetupAntigravityOptions = {
  root: string;
  latDir: string;
  template: string;
  hashes: Record<string, string>;
  ask: (message: string) => Promise<boolean>;
  style: 'global' | 'local' | 'npx';
  latBin: string;
  includeStop?: boolean;
  appendTemplateSection: (
    root: string,
    latDir: string,
    relPath: string,
    template: string,
    label: string,
    indent: string,
    ask: (message: string) => Promise<boolean>,
  ) => Promise<string | null>;
  writeTemplateFile: (
    root: string,
    latDir: string,
    relPath: string,
    template: string,
    genTarget: string | null,
    label: string,
    indent: string,
    ask: (message: string) => Promise<boolean>,
  ) => Promise<string | null>;
  ensureGitignored: (root: string, entry: string) => void;
  hasMcpServer: (root: string, configPath: string, key: string) => boolean;
  addMcpServer: (
    root: string,
    configPath: string,
    key: string,
    style: 'global' | 'local' | 'npx',
  ) => void;
};

export type SyncUnselectedAntigravityOptions = {
  root: string;
  latDir: string;
  template: string;
  hashes: Record<string, string>;
  ask: (message: string) => Promise<boolean>;
  latBin: string;
  includeStop: boolean;
  appendTemplateSection: SetupAntigravityOptions['appendTemplateSection'];
};

export async function syncUnselectedAntigravity(
  opts: SyncUnselectedAntigravityOptions,
): Promise<void> {
  const {
    root,
    latDir,
    template,
    hashes,
    ask,
    latBin,
    includeStop,
    appendTemplateSection,
  } = opts;

  const hooksRelPath = '.agents/hooks.json';
  const hooksPath = projectWritePath(root, join(root, hooksRelPath));
  if (existsSync(hooksPath)) {
    const existingRaw = readFileSync(hooksPath, 'utf-8');
    const parsed = parseAntigravityHooksJson(existingRaw);
    if (parsed && 'lat-md' in parsed) {
      const merged = mergeAntigravityHooks(existingRaw, latBin, includeStop);
      if (merged !== existingRaw) {
        writeProjectFile(root, join(root, hooksRelPath), merged);
      }
      hashes[hooksRelPath] = contentHash(merged);
    }
  }

  const geminiPath = projectWritePath(root, join(root, 'GEMINI.md'));
  if (
    existsSync(geminiPath) &&
    (readFileHash(latDir, 'GEMINI.md') !== null ||
      readFileSync(geminiPath, 'utf-8').includes('%% lat:begin %%'))
  ) {
    const hash = await appendTemplateSection(
      root,
      latDir,
      'GEMINI.md',
      template,
      'GEMINI.md',
      '  ',
      ask,
    );
    if (hash) hashes['GEMINI.md'] = hash;
  }
}

const geminiReadHook = 'lat-md-read-advice';

/** Only migrate the exact unnamed hook installed by previous releases. */
function isLegacyGeminiCommand(command: unknown): boolean {
  if (typeof command !== 'string') return false;
  // A local installation can move when mise or Node upgrades.
  if (
    /^\/[\w./@+-]+\/mise\/installs\/npm-plebeiantech-lat-md\/\d+\.\d+\.\d+(?:-fork\.\d+)?\/node_modules\/\.bin\/lat hook gemini AfterTool$/.test(
      command,
    ) ||
    /^\/[\w./@+-]+\/node \/[\w./@+-]+\/node_modules\/@plebeiantech\/lat\.md\/dist\/src\/cli\/index\.js hook gemini AfterTool$/.test(
      command,
    )
  )
    return true;
  return [
    'lat',
    'npx lat.md@latest',
    `npx ${NPX_PACKAGE}`,
    resolveLatBin(),
  ].some((bin) => command === `${bin} hook gemini AfterTool`);
}

/** Gemini CLI has its own workspace config and AfterTool event. */
export function syncGeminiReadHook(root: string, latBin: string): void {
  const path = projectWritePath(root, join(root, '.gemini/settings.json'));
  const raw = existsSync(path) ? readFileSync(path, 'utf-8') : '{}\n';
  const errors: ParseError[] = [];
  const settings = parse(raw, errors, { allowTrailingComma: true });
  if (
    errors.length ||
    !settings ||
    typeof settings !== 'object' ||
    Array.isArray(settings)
  ) {
    console.warn('  Could not read Gemini CLI settings. Existing file kept.');
    return;
  }
  const { hooks = {} } = settings;
  if (!hooks || typeof hooks !== 'object' || Array.isArray(hooks)) return;
  const { AfterTool = [] } = hooks;
  if (!Array.isArray(AfterTool)) return;
  const command = `${latBin} hook gemini AfterTool`;
  const matcher = '^read_file$';
  const eventPath = ['hooks', 'AfterTool'];
  let updated = raw;
  function edit(key: (string | number)[], value: unknown) {
    updated = applyEdits(
      updated,
      modify(updated, key, value, {
        formattingOptions: { insertSpaces: true, tabSize: 2 },
      }),
    );
  }
  for (const [i, entry] of AfterTool.entries()) {
    if (entry?.matcher !== matcher || !Array.isArray(entry.hooks)) continue;
    for (const [j, hook] of entry.hooks.entries()) {
      if (hook?.type !== 'command') continue;
      const key = [...eventPath, i, 'hooks', j];
      if (hook.name !== geminiReadHook) {
        if (
          Object.keys(entry).length !== 2 ||
          entry.hooks.length !== 1 ||
          Object.keys(hook).length !== 2 ||
          !isLegacyGeminiCommand(hook.command)
        )
          continue;
        edit([...key, 'name'], geminiReadHook);
      }
      if (hook.command !== command) edit([...key, 'command'], command);
      if (updated !== raw) writeProjectFile(root, path, updated);
      return;
    }
  }
  edit([...eventPath, -1], {
    matcher,
    hooks: [{ type: 'command', name: geminiReadHook, command }],
  });
  writeProjectFile(root, path, updated);
}

export async function setupAntigravity(
  opts: SetupAntigravityOptions,
): Promise<void> {
  const {
    root,
    latDir,
    template,
    hashes,
    ask,
    style,
    latBin,
    includeStop = true,
    appendTemplateSection,
    writeTemplateFile,
    ensureGitignored,
    hasMcpServer,
    addMcpServer,
  } = opts;

  const geminiHash = await appendTemplateSection(
    root,
    latDir,
    'GEMINI.md',
    template,
    'GEMINI.md',
    '  ',
    ask,
  );
  if (geminiHash) hashes['GEMINI.md'] = geminiHash;

  console.log('');
  console.log(
    styleText(
      'dim',
      '  Antigravity hooks inject lat.md reminders into prompts, enforce the',
    ),
  );
  console.log(
    styleText(
      'dim',
      includeStop
        ? '  comment convention on edits, and block finishing on check failures.'
        : '  comment convention on edits, and sync lat.md/ indexes after edits.',
    ),
  );

  const existingHooksPath = projectWritePath(
    root,
    join(root, '.agents/hooks.json'),
  );
  let hooksContent: string;
  if (existsSync(existingHooksPath)) {
    try {
      const existingRaw = readFileSync(existingHooksPath, 'utf-8');
      hooksContent = mergeAntigravityHooks(existingRaw, latBin, includeStop);
    } catch {
      hooksContent = antigravityHooksTemplate(latBin, includeStop);
    }
  } else {
    hooksContent = antigravityHooksTemplate(latBin, includeStop);
  }

  const hooksHash = await writeTemplateFile(
    root,
    latDir,
    '.agents/hooks.json',
    hooksContent,
    null,
    'Hooks (.agents/hooks.json)',
    '  ',
    ask,
  );
  if (hooksHash) hashes['.agents/hooks.json'] = hooksHash;

  console.log('');
  console.log(
    styleText(
      'dim',
      '  The lat-md skills teach the agent how to write and maintain lat.md/ files.',
    ),
  );

  const skillTemplate = readSkillTemplate();
  const skillHash = await writeTemplateFile(
    root,
    latDir,
    '.agents/skills/lat-md/SKILL.md',
    skillTemplate,
    'skill.md',
    'Skill (.agents/skills/lat-md/SKILL.md)',
    '  ',
    ask,
  );
  if (skillHash) hashes['.agents/skills/lat-md/SKILL.md'] = skillHash;

  try {
    const conventionsSkill = `${SKILL_FRONTMATTER}${readForkConventions()}`;
    const conventionsHash = await writeTemplateFile(
      root,
      latDir,
      '.agents/skills/lat-md-conventions/SKILL.md',
      conventionsSkill,
      'skill.md',
      'Skill (.agents/skills/lat-md-conventions/SKILL.md)',
      '  ',
      ask,
    );
    if (conventionsHash) {
      hashes['.agents/skills/lat-md-conventions/SKILL.md'] = conventionsHash;
    }
  } catch {}

  try {
    syncGeminiReadHook(root, latBin);
  } catch {
    console.warn('  Could not update Gemini CLI read advice settings.');
  }
  ensureGitignored(root, '.gemini');

  const mcpPath = join(root, '.mcp.json');
  if (hasMcpServer(root, mcpPath, 'mcpServers')) {
    console.log(styleText('green', '  MCP server') + ' already configured');
  } else {
    addMcpServer(root, mcpPath, 'mcpServers', style);
    console.log(
      styleText('green', '  MCP server') + ' registered in .mcp.json',
    );
  }
  ensureGitignored(root, '.mcp.json');
}
