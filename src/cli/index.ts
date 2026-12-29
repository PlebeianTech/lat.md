#!/usr/bin/env node
import { Command, InvalidArgumentError } from 'commander';
import {
  createCli,
  handleResult,
  packageVersion,
} from '@plebeiantech/lat.md-core/cli';
import { resolveContext } from '@plebeiantech/lat.md-core/cli/context';
import { registerForkCli } from '../fork/usage/cli-registration.js';
import { parseRerankUrl } from '../fork/decision-model-rerank.js';
import {
  DEFAULT_SEARCH_LIMIT,
  DEFAULT_MIN_SIMILARITY,
} from '../search/search.js';
function parsePort(value: string): number {
  if (!/^\d+$/.test(value)) {
    throw new InvalidArgumentError('port must be an integer from 1 to 65535');
  }
  const port = Number(value);
  if (port < 1 || port > 65_535) {
    throw new InvalidArgumentError('port must be an integer from 1 to 65535');
  }
  return port;
}

type UiRunOptions = {
  git: boolean;
  gitDiff?: string;
  host?: string;
  logoText?: string;
  port?: number;
};

type UiServerBuildTarget = 'node' | 'vercel';

function parseUiServerBuildTarget(value: string): UiServerBuildTarget {
  if (value !== 'node' && value !== 'vercel') {
    throw new InvalidArgumentError('target must be node or vercel');
  }
  return value;
}

function configureUiRun(command: Command): Command {
  return command
    .option('--logo-text <text>', 'top-left logo text')
    .option('--no-git', 'disable Git working-tree integration')
    .option(
      '--git-diff <ref>',
      'show Git changes since the merge base of <ref> and HEAD instead of only uncommitted edits',
    )
    .option('--host <address>', 'server listen address (default: 127.0.0.1)')
    .option(
      '--port <number>',
      'server port (default: 4242; explicit ports are strict)',
      parsePort,
    );
}

function parseSimilarityThreshold(value: string): number {
  const threshold = Number(value);
  if (!Number.isFinite(threshold) || threshold < 0 || threshold > 1) {
    throw new InvalidArgumentError(
      'min-similarity must be a number from 0 to 1',
    );
  }
  return threshold;
}

import { existsSync } from 'node:fs';
import { resolveCheckContext } from '@plebeiantech/lat.md-core/cli/context';

type CheckTargetArgs = { args: string[]; target?: string };
function splitCheckTarget(args: string[], name: string): CheckTargetArgs {
  let commandIndex = -1;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--dir') {
      i++;
      continue;
    }
    if (arg.startsWith('--dir=')) continue;
    if (arg.startsWith('-')) continue;
    commandIndex = i;
    break;
  }

  if (commandIndex === -1 || args[commandIndex] !== 'check') {
    return { args };
  }

  const separatorIndex = args.indexOf('--', commandIndex + 1);
  if (separatorIndex === -1) return { args };

  const targets = args.slice(separatorIndex + 1);
  if (targets.length !== 1 || targets[0] === '') {
    console.error(
      `error: \`${name} check --\` expects exactly one directory after \`--\``,
    );
    process.exit(1);
  }

  return {
    args: args.slice(0, separatorIndex),
    target: targets[0],
  };
}

const checkTargetArgs = splitCheckTarget(process.argv.slice(2), 'lat');
const program = new Command();
program
  .name('lat')
  .version(packageVersion(import.meta.url))
  .description(
    'Gliary (PlebeianTech’s distribution of lat.md) links Markdown to source code and tests.',
  )
  .option('--dir <path>', 'project root to look for lat.md in (default: cwd)')
  .option('--no-color', 'disable color output')
  .option('--verbose', 'show deprecation warnings and extra diagnostics');

if (checkTargetArgs.args.includes('--verbose')) process.noDeprecation = false;
else process.noDeprecation = true;

const args = checkTargetArgs.args;

program
  .command('locate')
  .description('Find section(s) by name or text')
  .argument('<query>', 'name or text to search for')
  .action(async (query: string) => {
    const ctx = resolveContext(program.opts());
    const { locateCommand } =
      await import('@plebeiantech/lat.md-core/cli/locate');
    handleResult(await locateCommand(ctx, query));
  });

program
  .command('section')
  .description(
    'Show a section with its content, outgoing refs, and incoming refs',
  )
  .argument('<query>', 'section id to look up')
  .action(async (query: string) => {
    const ctx = resolveContext(program.opts());
    const { sectionCommand } =
      await import('@plebeiantech/lat.md-core/cli/section');
    handleResult(await sectionCommand(ctx, query));
  });

program
  .command('paths')
  .description('Show configuration, cache, and temporary file locations')
  .option('--config', 'show only the user configuration file path')
  .action(async (options: { config?: boolean }) => {
    const { pathsCommand } =
      await import('@plebeiantech/lat.md-core/cli/paths');
    console.log(pathsCommand({ ...program.opts(), ...options, search: true }));
  });

async function runUi(opts: UiRunOptions): Promise<void> {
  const ctx = resolveContext(program.opts());
  const parent = ui.opts<UiRunOptions>();
  const git = opts.git && parent.git;
  const gitBase = opts.gitDiff ?? parent.gitDiff;
  if (gitBase !== undefined && !git) {
    handleResult({
      isError: true,
      output: '--git-diff cannot be combined with --no-git',
    });
    return;
  }
  const { uiCommand } = await import('./ui.js');
  handleResult(
    await uiCommand(ctx, {
      git,
      gitBase,
      host: opts.host ?? parent.host,
      logoText: opts.logoText ?? parent.logoText,
      port: opts.port ?? parent.port,
    }),
  );
}

const ui = configureUiRun(
  program.command('ui').description('Run or build the Lat UI'),
).action(runUi);

configureUiRun(
  ui.command('run').description('Run the local Lat UI server'),
).action(async (opts: UiRunOptions) => {
  await runUi(opts);
});

const uiBuild = ui.command('build').description('Build a deployable Lat UI');

uiBuild
  .command('static')
  .description('Build a fully static, read-only Lat UI')
  .argument(
    '[output]',
    'output directory relative to the project (default: .lat-build/static)',
    '.lat-build/static',
  )
  .option('--base <path>', 'deployment base path', '/')
  .option('--force', 'replace an existing output path')
  .option('--logo-text <text>', 'top-left logo text')
  .option(
    '--git-diff <ref>',
    'render Git changes since the merge base of <ref> and HEAD (use HEAD for uncommitted edits only)',
  )
  .action(
    async (
      output: string,
      opts: {
        base: string;
        force?: boolean;
        gitDiff?: string;
        logoText?: string;
      },
    ) => {
      const ctx = resolveContext(program.opts());
      const { uiBuildCommand } = await import('./ui-build.js');
      handleResult(
        await uiBuildCommand(ctx, output, {
          basePath: opts.base,
          force: opts.force,
          gitBase: opts.gitDiff ?? ui.opts<UiRunOptions>().gitDiff,
          logoText:
            opts.logoText ?? (ui.opts() as { logoText?: string }).logoText,
        }),
      );
    },
  );

uiBuild
  .command('server')
  .description('Build a static Lat UI with a portable search server')
  .argument(
    '[output]',
    'output directory (default: .lat-build/server for node, .vercel/output for vercel)',
  )
  .option('--base <path>', 'deployment base path', '/')
  .option('--force', 'replace an existing output path')
  .option('--logo-text <text>', 'top-left logo text')
  .option(
    '--git-diff <ref>',
    'render Git changes since the merge base of <ref> and HEAD (use HEAD for uncommitted edits only)',
  )
  .option(
    '--target <target>',
    'deployment target: node or vercel',
    parseUiServerBuildTarget,
    'node',
  )
  .action(
    async (
      output: string | undefined,
      opts: {
        base: string;
        force?: boolean;
        gitDiff?: string;
        logoText?: string;
        target: UiServerBuildTarget;
      },
    ) => {
      const ctx = resolveContext(program.opts());
      const { uiBuildServerCommand } = await import('./ui-build-server.js');
      handleResult(
        await uiBuildServerCommand(ctx, output, {
          basePath: opts.base,
          force: opts.force,
          gitBase: opts.gitDiff ?? ui.opts<UiRunOptions>().gitDiff,
          logoText:
            opts.logoText ?? (ui.opts() as { logoText?: string }).logoText,
          target: opts.target,
        }),
      );
    },
  );

program
  .command('refs')
  .description('Find references to a section')
  .argument('<query>', 'section id to find references for')
  .option('--scope <scope>', 'where to search: md, code, or md+code', 'md+code')
  .action(async (query: string, opts: { scope: string }) => {
    const scope = opts.scope;
    if (scope !== 'md' && scope !== 'code' && scope !== 'md+code') {
      console.error(`Unknown scope: ${scope}. Use md, code, or md+code.`);
      process.exit(1);
    }
    const ctx = resolveContext(program.opts());
    const { refsCommand } = await import('@plebeiantech/lat.md-core/cli/refs');
    handleResult(await refsCommand(ctx, query, scope));
  });

const external = program
  .command('external')
  .description('Manage pinned external source repositories');

external
  .command('add')
  .argument('[handle]', 'stable external source handle')
  .argument('[repo]', 'canonical HTTPS Git repository')
  .option('--commit <commit-or-ref>', 'commit, branch, or tag to pin')
  .option('--prefix <path>', 'repository path prefix')
  .option(
    '--default-file-extension <extension>',
    'extension for external paths that omit one',
  )
  .option('--strategy <strategy>', 'retrieval strategy: fetch or checkout')
  .option('--fetch-url <template>', 'raw-file URL template')
  .action(
    async (
      handle: string | undefined,
      repo: string | undefined,
      opts: {
        commit?: string;
        prefix?: string;
        defaultFileExtension?: string;
        strategy?: string;
        fetchUrl?: string;
      },
    ) => {
      const ctx = resolveContext(program.opts());
      const { externalAddCommand } =
        await import('@plebeiantech/lat.md-core/cli/external');
      handleResult(await externalAddCommand(ctx, handle, repo, opts));
    },
  );

external
  .command('show')
  .argument('<source>', 'handle or exact external target')
  .option('--json', 'emit structured JSON')
  .action(async (source: string, opts: { json?: boolean }) => {
    const ctx = resolveContext(program.opts());
    const { externalShowCommand } =
      await import('@plebeiantech/lat.md-core/cli/external');
    handleResult(await externalShowCommand(ctx, source, !!opts.json));
  });

external
  .command('list')
  .option('--json', 'emit structured JSON')
  .action(async (opts: { json?: boolean }) => {
    const ctx = resolveContext(program.opts());
    const { externalListCommand } =
      await import('@plebeiantech/lat.md-core/cli/external');
    handleResult(await externalListCommand(ctx, !!opts.json));
  });

const check = program
  .command('check')
  .usage('[subcommand] [-- <directory>]')
  .description('Validate markdown, links, code references, and structure')
  .option('--fix', 'generate/update directory index files from frontmatter')
  .option('--profile', 'show detailed validation timing')
  .action(async (opts: { fix?: boolean; profile?: boolean }) => {
    const ctx = resolveCheckContext(program.opts(), checkTargetArgs.target);
    const { checkAllCommand } =
      await import('@plebeiantech/lat.md-core/cli/check');
    handleResult(
      await checkAllCommand(ctx, {
        fix: opts.fix,
        profile: !!opts.profile,
      }),
    );
  });

check
  .command('md')
  .usage('[-- <directory>]')
  .description('Validate wiki links in markdown files')
  .action(async () => {
    const ctx = resolveCheckContext(program.opts(), checkTargetArgs.target);
    const { checkMdCommand } =
      await import('@plebeiantech/lat.md-core/cli/check');
    handleResult(await checkMdCommand(ctx));
  });

check
  .command('links')
  .usage('[-- <directory>]')
  .description('Validate relative markdown links')
  .action(async () => {
    const ctx = resolveCheckContext(program.opts(), checkTargetArgs.target);
    const { checkLinksCommand } =
      await import('@plebeiantech/lat.md-core/cli/check');
    handleResult(await checkLinksCommand(ctx));
  });

check
  .command('code-refs')
  .usage('[-- <directory>]')
  .description('Validate @lat code references and coverage')
  .action(async () => {
    const ctx = resolveCheckContext(program.opts(), checkTargetArgs.target);
    const { checkCodeRefsCommand } =
      await import('@plebeiantech/lat.md-core/cli/check');
    handleResult(await checkCodeRefsCommand(ctx));
  });

check
  .command('index')
  .usage('[-- <directory>]')
  .description('Validate directory index files')
  // No `.option('--fix', ...)` here: the parent `check` command already
  // declares `--fix` (see line ~133 above), and commander resolves a flag
  // shared by parent and child against the PARENT, leaving this action's
  // own `opts.fix` permanently `undefined`. Re-adding a same-named option
  // on this subcommand silently reintroduces that no-op bug (lat-t1y.31) —
  // read it off `check.opts()` instead.
  .action(async () => {
    const ctx = resolveCheckContext(program.opts(), checkTargetArgs.target);
    const { checkIndexCommand } =
      await import('@plebeiantech/lat.md-core/cli/check');
    handleResult(await checkIndexCommand(ctx, { fix: check.opts().fix }));
  });

check
  .command('sections')
  .usage('[-- <directory>]')
  .description('Validate section leading paragraphs')
  .action(async () => {
    const ctx = resolveCheckContext(program.opts(), checkTargetArgs.target);
    const { checkSectionsCommand } =
      await import('@plebeiantech/lat.md-core/cli/check');
    handleResult(await checkSectionsCommand(ctx));
  });

check
  .command('mode')
  .usage('[-- <directory>]')
  .description('Validate Diátaxis modes and document shape')
  .action(async () => {
    const ctx = resolveCheckContext(program.opts(), checkTargetArgs.target);
    const { checkModeCommand } =
      await import('@plebeiantech/lat.md-core/cli/check');
    handleResult(await checkModeCommand(ctx));
  });

check
  .command('status')
  .usage('[-- <directory>]')
  .description('Validate provenance status and detect stale reviews')
  .action(async () => {
    const ctx = resolveCheckContext(program.opts(), checkTargetArgs.target);
    const { checkStatusCommand } =
      await import('@plebeiantech/lat.md-core/cli/check');
    handleResult(await checkStatusCommand(ctx));
  });

async function runExpand(
  text: string | undefined,
  opts: { stdin?: boolean },
): Promise<void> {
  if (opts.stdin) {
    const chunks: Buffer[] = [];
    for await (const chunk of process.stdin) {
      chunks.push(chunk);
    }
    text = Buffer.concat(chunks).toString('utf-8');
  }
  if (!text) {
    console.error('Provide text as an argument or use --stdin');
    process.exit(1);
  }
  const ctx = resolveContext(program.opts());
  const { expandCommand } =
    await import('@plebeiantech/lat.md-core/cli/expand');
  const result = await expandCommand(ctx, text);
  if (result.isError) {
    console.error(result.output);
    process.exit(1);
  }
  // Use stdout.write (no trailing newline) for piping
  process.stdout.write(result.output);
}

program
  .command('expand')
  .description('Expand [[refs]] in text to lat.md section locations')
  .argument('[text]', 'text containing [[refs]]')
  .option('--stdin', 'read text from stdin')
  .action(runExpand);

// Deprecated alias — hidden from --help
program
  .command('prompt', { hidden: true })
  .argument('[text]')
  .option('--stdin')
  .action(async (text: string | undefined, opts: { stdin?: boolean }) => {
    console.error(
      'Warning: `lat prompt` is deprecated, use `lat expand` instead.',
    );
    await runExpand(text, opts);
  });

program
  .command('search')
  .description('Hybrid search across lat.md sections')
  .argument('[query]', 'search query in plain English')
  .option(
    '--limit <n>',
    `max results (default: ${DEFAULT_SEARCH_LIMIT})`,
    String(DEFAULT_SEARCH_LIMIT),
  )
  .option(
    '--preview <variant>',
    'preview passage, intro, or both',
    (value: string) => {
      if (!['passage', 'intro', 'both'].includes(value))
        throw new InvalidArgumentError(
          'preview must be passage, intro, or both',
        );
      return value;
    },
    'passage',
  )
  .option('--debug', 'show retrieval scores and candidate diagnostics')
  .option(
    '--min-similarity <score>',
    `minimum cosine similarity score (default: ${DEFAULT_MIN_SIMILARITY})`,
    parseSimilarityThreshold,
  )
  .option(
    '--rerank <url>',
    'reorder results with the decision model at this http(s) URL',
    parseRerankUrl,
  )
  .action(
    async (
      query: string | undefined,
      opts: {
        limit: string;
        debug?: boolean;
        minSimilarity?: number;
        preview?: 'passage' | 'intro' | 'both';
        rerank?: string;
      },
    ) => {
      const ctx = resolveContext(program.opts());
      const { searchCommand, cliProgress } = await import('./search.js');
      const progress = cliProgress(ctx.styler);
      const result = await searchCommand(
        ctx,
        query,
        {
          limit: parseInt(opts.limit),
          debug: opts.debug,
          minSimilarity: opts.minSimilarity,
          preview: opts.preview,
          rerank: opts.rerank,
        },
        progress,
      );
      handleResult(result);
    },
  );

program
  .command('reindex')
  .description('Rebuild the embedding index; switch backends if needed')
  .option('--local', 'use the local model (ignore LAT_LLM_KEY)')
  .option(
    '--remote',
    'use the hosted API from LAT_LLM_KEY (override a local pin)',
  )
  .option('--yes', 'assume yes to prompts (non-interactive)')
  .action(
    async (opts: { local?: boolean; remote?: boolean; yes?: boolean }) => {
      const ctx = resolveContext(program.opts());
      const { reindexCommand } = await import('./reindex.js');
      handleResult(await reindexCommand(ctx, opts));
    },
  );

program
  .command('gen')
  .description(
    'Generate a file to stdout (agents.md, claude.md, cursor-rules.md, github-wiki-workflow)',
  )
  .argument(
    '<target>',
    'file to generate: agents.md, claude.md, cursor-rules.md, github-wiki-workflow',
  )
  .option(
    '--branch <name>',
    'branch that triggers the workflow (github-wiki-workflow only; default: main)',
  )
  .option(
    '--node-version <version>',
    'Node.js version for the build job (github-wiki-workflow only; default: lts/*)',
  )
  .action(
    async (target: string, opts: { branch?: string; nodeVersion?: string }) => {
      const { genCmd } = await import('./gen.js');
      await genCmd(target, program.opts().dir, opts);
    },
  );

program
  .command('init')
  .description('Initialize a lat.md directory')
  .argument('[dir]', 'target directory (default: cwd)')
  .option('--experimental', 'choose experimental features for this project')
  .action(
    async (dir: string | undefined, options: { experimental?: boolean }) => {
      const { initCmd } = await import('./init.js');
      await initCmd(dir, options);
    },
  );

program
  .command('hook')
  .description('Handle Git and agent hooks')
  .argument('<hook>', 'git-pre-commit or agent name (claude, codex, cursor)')
  .argument('[event]', 'agent event (UserPromptSubmit, Stop, or stop)')
  .action(async (agent: string, event?: string) => {
    const { hookCmd } = await import('./hook.js');
    await hookCmd(agent, event);
  });

program
  .command('mcp')
  .description('Start the MCP server (stdio transport)')
  .action(async () => {
    const { startMcpServer } = await import('../mcp/server.js');
    await startMcpServer();
  });

program
  .command('config', { hidden: true })
  .description('Alias for paths --config')
  .action(async () => {
    const { pathsCommand } =
      await import('@plebeiantech/lat.md-core/cli/paths');
    console.log(pathsCommand({ config: true }));
  });

program
  .command('graph')
  .description(
    'Export the knowledge graph, or reconstruct it at a git revision',
  )
  .option('--format <format>', 'output format: json, mermaid, dot', 'json')
  .option('--at <rev>', 'reconstruct the graph at a git revision')
  .option('--since <rev>', 'diff the graph since a git revision')
  .action(async (opts: { format?: string; at?: string; since?: string }) => {
    const ctx = resolveContext(program.opts());
    const { graphCommand } = await import('./graph.js');
    handleResult(await graphCommand(ctx, opts));
  });

const wikiCmd = program
  .command('wiki')
  .description('Publish Diátaxis documentation to GitHub Wiki');

wikiCmd
  .command('build [output]')
  .description('Build GitHub Wiki pages into a directory')
  .option(
    '--repo <owner/repo-or-url>',
    'GitHub repository to resolve blob links against',
  )
  .option('--ref <ref>', 'Git revision for source links')
  .action(async (output?: string, opts?: { repo?: string; ref?: string }) => {
    const ctx = resolveContext(program.opts());
    const { wikiBuildCommand } = await import('./wiki.js');
    try {
      handleResult(await wikiBuildCommand(ctx, output, opts));
    } catch (err: unknown) {
      handleResult({ output: (err as Error).message, isError: true });
    }
  });

wikiCmd
  .command('publish')
  .description('Publish GitHub Wiki pages to companion .wiki.git repository')
  .option('--remote <remote-or-url>', 'Git remote or URL (default: origin)')
  .option('--repo <owner/repo-or-url>', 'GitHub repository for blob links')
  .option('--ref <ref>', 'Git revision for source links')
  .option('--message <message>', 'Commit message for the wiki push')
  .option('--dry-run', 'Commit locally in the clone without pushing')
  .action(
    async (opts?: {
      remote?: string;
      repo?: string;
      ref?: string;
      message?: string;
      dryRun?: boolean;
    }) => {
      const ctx = resolveContext(program.opts());
      const { wikiPublishCommand } = await import('./wiki.js');
      handleResult(await wikiPublishCommand(ctx, opts));
    },
  );

registerForkCli(program);
await program.parseAsync(checkTargetArgs.args, { from: 'user' });
