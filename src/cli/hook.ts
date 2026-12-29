import { execSync } from 'node:child_process';
import { lstatSync, readFileSync } from 'node:fs';
import { dirname, extname, join } from 'node:path';
import { findLatticeDir } from '@plebeiantech/lat.md-core/project-discovery';
import { findSections } from '@plebeiantech/lat.md-core/lattice-model';
import {
  plainStyler,
  type CmdContext,
} from '@plebeiantech/lat.md-core/context';
import { runSearch } from './search.js';
import { DEFAULT_SEARCH_LIMIT } from '../search/search.js';
import { formatPromptSearchMatches } from './fork-prompt-search.js';
import {
  findUngroundedPromptFiles,
  formatCoverageGapNotice,
} from './fork-coverage-preflight.js';
import { findUnreviewedSectionsForDiff } from './fork-stop-impact.js';
import {
  checkMd,
  checkLinks,
  checkCodeRefs,
  checkDocumentRoutes,
  checkIndex,
  checkSections,
  checkDiagrams,
} from '@plebeiantech/lat.md-core/cli/check';
import { CheckRunContext } from '@plebeiantech/lat.md-core/cli/check-context';
import { isSourceFileExtension } from '@plebeiantech/lat.md-core/source-formats';
import { commandProjectAnalysis } from '@plebeiantech/lat.md-core/project-analysis';
import { checkMode } from '@plebeiantech/lat.md-core/cli/check-mode';
import { checkStatus } from '@plebeiantech/lat.md-core/cli/check-status';
import { checkFrontmatter } from '@plebeiantech/lat.md-core/cli/check-frontmatter';
import { checkCoverage } from '@plebeiantech/lat.md-core/cli/check-coverage';
import { federateTags, taggedDocsForFiles } from '../knowledge/index.js';
import {
  loadSessionMarkers,
  saveSessionMarkers,
} from '../knowledge/session.js';
import {
  computeCommentReminder,
  type PostToolUseInput,
} from './comment-reminder.js';
import { handlePreToolUse } from './comment-guard.js';
import {
  handleAntigravityHook,
  isManualValidationOptOut,
} from '../fork/antigravity-hook.js';
import { emitPostToolContext } from '../fork/memory/dispatch.js';
import { claudeReadRefAdvice } from '../fork/read-ref-claude-hook.js';
import { reviewAdviceForPostToolUse } from '../fork/read-review-advice.js';
import { geminiReadHook } from '../fork/read-review-google.js';
import { isRepeatedSyncReminder } from '../fork/stop-reminder-memory.js';
import { stopSyncMessage } from '../fork/stop-sync-message.js';
import { stopDiffBase } from '../fork/stop-diff-base.js';
import { neverDownloadModelInThisProcess } from '../fork/multi-qa-search-model.js';
import { usesCommitChecks } from './experiments.js';

function outputPromptSubmit(context: string): void {
  process.stdout.write(
    JSON.stringify({
      hookSpecificOutput: {
        hookEventName: 'UserPromptSubmit',
        additionalContext: context,
      },
    }),
  );
}

function outputPostToolUse(eventName: string, context: string): void {
  process.stdout.write(
    JSON.stringify({
      hookSpecificOutput: {
        hookEventName: eventName,
        additionalContext: context,
      },
    }),
  );
}

/**
 * Cursor reads a flat `additional_context` field, where Claude and Codex read
 * a nested `hookSpecificOutput`. Same reminder, different envelope.
 */
function outputCursorPostToolUse(context: string): void {
  process.stdout.write(JSON.stringify({ additional_context: context }));
}

function outputStop(reason: string): void {
  process.stdout.write(
    JSON.stringify({
      decision: 'block',
      reason,
    }),
  );
}

function outputCursorStop(reason: string): void {
  process.stdout.write(
    JSON.stringify({
      followup_message: reason,
    }),
  );
}

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf-8');
}

function makeHookCtx(latDir: string): CmdContext {
  return {
    latDir,
    projectRoot: dirname(latDir),
    styler: plainStyler,
    mode: 'cli',
  };
}

/**
 * Semantic-search enrichment, plus the files it matched. The file list is
 * returned rather than re-derived by a second `runSearch` call: the search is
 * the expensive part of this hook, and a second call would also have to
 * repeat the failure handling below — which, when it was missing, silently
 * dropped the caller's [[ref]] federation whenever the index was unusable.
 */
type SearchEnrichment = { text: string | null; filePaths: string[] };

async function searchContextForPrompt(
  ctx: CmdContext,
  userPrompt: string,
): Promise<SearchEnrichment> {
  let result;
  try {
    // Read-only: search an existing index but never build/update it here. A fresh
    // repo's first prompt must not trigger a full local embed pass — that's what
    // `lat search` / `lat reindex` are for. Returns no matches until then.
    result = await runSearch(
      ctx.latDir,
      userPrompt,
      DEFAULT_SEARCH_LIMIT,
      undefined,
      {
        buildIndex: false,
        project: await commandProjectAnalysis(ctx),
      },
    );
  } catch {
    // No usable backend (e.g. reindex required, key rejected) — skip semantic
    // enrichment silently rather than blocking the user's prompt.
    return { text: null, filePaths: [] };
  }
  const filePaths = result.matches.map((m) => m.section.filePath);
  const text = await formatPromptSearchMatches(ctx, result.matches);
  return { text, filePaths };
}

async function handleUserPromptSubmit(): Promise<void> {
  let userPrompt = '';
  let sessionId: string | undefined;
  try {
    const raw = await readStdin();
    const input = JSON.parse(raw);
    userPrompt = input.user_prompt ?? input.prompt ?? '';
    sessionId = input.session_id;
  } catch {
    // If we can't parse stdin, still emit the reminder
  }

  const parts: string[] = [];

  parts.push(
    "Before starting work, run `lat search` with one or more queries describing the user's intent.",
    'ALWAYS do this, even when the task seems straightforward — search results may reveal critical design details, protocols, or constraints.',
    'Use `lat section` to read the full content of relevant matches.',
    'Do not read files, write code, or run commands until you have searched.',
    '',
    usesCommitChecks()
      ? 'Remember: `lat.md/` must stay in sync with meaningful codebase state. Update relevant current-state sections and stage documentation with the implementation before committing. Agent commits are validated by `lat hook git-pre-commit`. Validation checks staged content by default, or the working tree when `lat.git-pre-commit.validation` is set to `working-tree`. Fix validation errors before retrying. The hook may also stop a commit to request a review of Lat coverage. After reviewing, you may retry with `LAT_BYPASS_COMMIT_HOOK=1 git commit ...` if no documentation update is needed or the changes are already covered. If coverage is missing, update and stage the relevant documentation first, then retry with the flag. This flag skips only the review reminder; validation and other Git hooks still run. Keep proposals and future work outside `lat.md/` unless explicitly requested there. Do not add journal/changelog notes or insignificant details.'
      : 'Remember: `lat.md/` must stay in sync with meaningful codebase state. If you change implemented behavior, architecture, or tests, update the relevant current-state sections and run `lat check` before finishing. Plans may be drafted in `lat.md/` alongside implementation, with the intent that by commit time they describe what was implemented. Otherwise, keep proposals, hypothetical designs, and future work outside `lat.md/` unless the user explicitly requests them there. Do not use `lat.md/` as a journal/changelog or add notes for insignificant details.',
  );

  const latDir = findLatticeDir();
  if (latDir && userPrompt) {
    const ctx = makeHookCtx(latDir);
    const project = await commandProjectAnalysis(ctx);
    const { allSections } = project;

    try {
      const ungroundedFiles = await findUngroundedPromptFiles(
        project,
        userPrompt,
      );
      const gapNotice = formatCoverageGapNotice(ungroundedFiles);
      if (gapNotice) {
        parts.push('', gapNotice);
      }
    } catch {}

    // Search for relevant sections and include their full content
    let searchFilePaths: string[] = [];
    try {
      const searchContext = await searchContextForPrompt(ctx, userPrompt);
      searchFilePaths = searchContext.filePaths;
      if (searchContext.text) {
        parts.push('', searchContext.text);
      }
    } catch {
      // Search failed (no key, index error, etc.) — agent can search manually
    }

    // Federate tagged-document knowledge: documents named by [[refs]] in the
    // prompt, then documents behind the semantic search matches. Wrapped in
    // one try/catch, like every other enrichment above — a failing store
    // lookup must never fail the user's prompt.
    try {
      const filePaths: string[] = [];

      // [[refs]] resolution must work with no embedding index built, so it
      // reuses findSections (the same resolver expandPrompt uses) rather
      // than any semantic search path.
      const refTargets = [...userPrompt.matchAll(/\[\[([^\]]+)\]\]/g)].map(
        (m) => m[1],
      );
      if (refTargets.length > 0) {
        for (const target of refTargets) {
          const matches = findSections(allSections, target);
          if (matches.length > 0) {
            filePaths.push(matches[0].section.filePath);
          }
        }
      }

      // Reuses what searchContextForPrompt already matched. Searching again here
      // would double the cost of every prompt, and an unusable index makes
      // runSearch throw — which abandoned the [[ref]] paths collected above,
      // even though resolving those never touches the index at all.
      filePaths.push(...searchFilePaths);

      const docs = await taggedDocsForFiles(ctx.projectRoot, filePaths);
      const sessionMarkers = loadSessionMarkers(sessionId);
      const federated = await federateTags(docs, {
        projectRoot: ctx.projectRoot,
        seen: sessionMarkers.markers.seen,
        attemptedEmpty: sessionMarkers.markers.attemptedEmpty,
        prompt: userPrompt,
      });
      saveSessionMarkers(sessionMarkers);
      if (federated) {
        parts.push('', federated);
      }
    } catch {
      // No stores available, no tagged docs, etc. — skip federation silently.
    }
  }

  outputPromptSubmit(parts.join('\n'));
}

/**
 * Reminds the agent of the `// @lat:` convention when it writes a comment
 * into code via Edit/Write. See `computeCommentReminder` for the rules.
 * Deliberately a reminder, not a gate: any failure here (bad stdin, fs
 * errors) is swallowed and simply produces no output — it must never fail
 * the edit that triggered it.
 */
async function handlePostToolUse(
  agent: 'claude' | 'codex',
  hook: 'PostToolUse' | 'PostToolUseFailure' = 'PostToolUse',
): Promise<void> {
  try {
    const raw = await readStdin();
    const input = JSON.parse(raw) as PostToolUseInput;
    const toolName = input.tool_name ?? '';
    let advice: string | null = null;
    if (hook === 'PostToolUse' && /^(Edit|Write|MultiEdit)$/.test(toolName)) {
      advice = computeCommentReminder(input);
    } else if (hook === 'PostToolUse') {
      const hint = await reviewAdviceForPostToolUse(input, agent);
      const refs =
        agent === 'claude' && toolName === 'Read'
          ? claudeReadRefAdvice(input)
          : null;
      advice = [refs, hint].filter(Boolean).join('\n\n');
    }
    await emitPostToolContext(agent, hook, input, advice, outputPostToolUse);
  } catch {
    // Never fail the tool call over a malformed payload or an fs error.
  }
}

/**
 * Cursor's postToolUse payload names things differently from Claude's: the
 * path and content sit at the top level of `tool_input` under keys Cursor
 * chooses, and the tool is `Write` rather than `Edit`/`Write`/`MultiEdit`.
 * Normalize onto the shape `computeCommentReminder` already understands
 * rather than teaching that function a second dialect.
 */
async function handleCursorPostToolUse(): Promise<void> {
  try {
    const raw = await readStdin();
    const input = JSON.parse(raw) as {
      tool_name?: string;
      conversation_id?: string;
      cwd?: string;
      tool_input?: Record<string, unknown>;
    };
    if (!/^(Write|Edit|MultiEdit)$/i.test(input.tool_name ?? '')) return;

    const ti = input.tool_input ?? {};
    const filePath = (ti['file_path'] ?? ti['path'] ?? ti['target_file']) as
      | string
      | undefined;
    if (!filePath) return;
    const content = (ti['content'] ?? ti['contents'] ?? ti['new_string']) as
      | string
      | undefined;

    const context = computeCommentReminder({
      hook_event_name: 'postToolUse',
      session_id: input.conversation_id,
      cwd: input.cwd,
      tool_name: 'Write',
      tool_input: {
        file_path: filePath,
        ...(content === undefined ? {} : { content }),
        ...(Array.isArray(ti['edits'])
          ? { edits: ti['edits'] as { new_string?: string }[] }
          : {}),
      },
    });
    if (context) outputCursorPostToolUse(context);
  } catch {
    // Never fail the tool call over a malformed payload or an fs error.
  }
}

/** Minimum diff size (in lines) to consider "significant" code change. */
/** Minimum code change size (lines) before we consider flagging lat.md/ sync. */
const DIFF_THRESHOLD = 5;

/** lat.md/ changes below this ratio of code changes trigger a sync reminder. */
const LATMD_RATIO = 0.05;

/** If lat.md/ changes exceed this many lines, skip the ratio check entirely. */
const LATMD_UPPER_THRESHOLD = 50;

type DiffFileKind = 'code' | 'latMd';

function diffFileKind(file: string): DiffFileKind | null {
  if (file.startsWith('lat.md/')) return 'latMd';
  if (isSourceFileExtension(extname(file))) return 'code';
  return null;
}

/** Count a regular text file's lines as additions, matching Git numstat. */
function countUntrackedFileLines(projectRoot: string, file: string): number {
  try {
    const path = join(projectRoot, file);
    if (!lstatSync(path).isFile()) return 0;
    const text = readFileSync(path, 'utf-8');
    if (text.length === 0) return 0;
    return text.split('\n').length - (text.endsWith('\n') ? 1 : 0);
  } catch {
    return 0;
  }
}

/**
 * Measure code vs `lat.md/` churn since the diff base, in lines. Combines tracked
 * changes (`git diff <the diff base> --numstat`) with untracked files
 * (`git ls-files --others --exclude-standard -z`). Counting untracked files is
 * what makes a freshly scaffolded, never-committed `lat.md/` register as
 * updated — otherwise its edits are invisible to `git diff HEAD` and the sync
 * reminder fires on every turn until `lat.md/` is committed (issue #61).
 * Both scans are scoped and made relative to `projectRoot`, so a Lat project
 * nested in a larger worktree neither misses its own `lat.md/` paths nor counts
 * changes from sibling projects.
 * Outside a Git worktree both scans contribute zero churn by design: Git is
 * optional, so the hook still validates the project but skips the sync ratio.
 */
export function analyzeDiff(projectRoot: string): {
  codeLines: number;
  latMdLines: number;
} {
  let codeLines = 0;
  let latMdLines = 0;

  const tally = (kind: DiffFileKind, changed: number): void => {
    if (kind === 'latMd') {
      latMdLines += changed;
    } else {
      codeLines += changed;
    }
  };

  // Tracked changes vs the diff base. Throws when there is no HEAD yet (a repo with no
  // commits) or no repo at all; the untracked scan below still runs.
  try {
    const base = stopDiffBase(projectRoot);
    const output = execSync(`git diff ${base} --numstat --relative -- .`, {
      cwd: projectRoot,
      encoding: 'utf-8',
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    // Each line: "added\tremoved\tfile" (e.g. "42\t11\tsrc/cli/hook.ts")
    for (const line of output.split('\n')) {
      const parts = line.split('\t');
      if (parts.length < 3) continue;
      const added = parseInt(parts[0], 10) || 0;
      const removed = parseInt(parts[1], 10) || 0;
      const kind = diffFileKind(parts[2]);
      if (kind) tally(kind, added + removed);
    }
  } catch {
    // Not a git repo, or no HEAD — fall through to the untracked scan.
  }

  // NUL-delimited output preserves spaces, non-ASCII names, and newlines.
  // Classify paths before reading so unrelated untracked files are never read.
  try {
    const output = execSync(
      'git ls-files --others --exclude-standard -z -- .',
      {
        cwd: projectRoot,
        encoding: 'utf-8',
        stdio: ['ignore', 'pipe', 'ignore'],
      },
    );
    for (const file of output.split('\0')) {
      if (!file) continue;
      const kind = diffFileKind(file);
      if (!kind) continue;
      tally(kind, countUntrackedFileLines(projectRoot, file));
    }
  } catch {
    // Not a Git repo — diff-based sync analysis is intentionally disabled.
  }

  return { codeLines, latMdLines };
}

export type StopStatus = {
  checkFailed: boolean;
  totalErrors: number;
  needsSync: boolean;
  codeLines: number;
  latMdLines: number;
  impactedSections?: string[];
  callerSections?: string[];
};

export async function getStopStatus(latDir: string): Promise<StopStatus> {
  const projectRoot = dirname(latDir);
  const run = new CheckRunContext(latDir, projectRoot);
  // Must stay in step with `checkAllCommand` in check.ts. A check counted
  // there but not here lets the Stop hook call a failing tree clean, which
  // silently disables the very enforcement the check was added for.
  const [
    md,
    linkErrors,
    code,
    indexErrors,
    sectionErrors,
    diagramErrors,
    modeErrors,
    statusErrors,
    fmErrors,
    coverageErrors,
  ] = await Promise.all([
    checkMd(latDir, projectRoot, run),
    checkLinks(latDir, run),
    checkCodeRefs(latDir, projectRoot, run),
    Promise.all([
      checkIndex(latDir, run),
      checkDocumentRoutes(latDir, run),
    ]).then((errors) => errors.flat()),
    checkSections(latDir, projectRoot, run),
    checkDiagrams(latDir, projectRoot, run),
    checkMode(latDir, projectRoot),
    checkStatus(latDir, projectRoot),
    checkFrontmatter(latDir, projectRoot),
    checkCoverage(latDir, projectRoot),
  ]);
  const uniqueRefErrors = new Set(
    [...md.errors, ...linkErrors, ...code.errors].map(
      (error) =>
        `${error.file}\0${error.line}\0${error.target}\0${error.message}`,
    ),
  );
  const totalErrors =
    uniqueRefErrors.size +
    indexErrors.length +
    sectionErrors.length +
    diagramErrors.filter((error) => error.severity !== 'warning').length +
    modeErrors.length +
    statusErrors.length +
    fmErrors.length +
    coverageErrors.length;
  const checkFailed = totalErrors > 0;

  const { codeLines, latMdLines } = analyzeDiff(projectRoot);
  let needsSync = false;
  if (codeLines >= DIFF_THRESHOLD && latMdLines < LATMD_UPPER_THRESHOLD) {
    const effectiveLatMd = latMdLines === 0 ? 0 : Math.max(latMdLines, 1);
    needsSync = effectiveLatMd < codeLines * LATMD_RATIO;
  }

  let impactedSections: string[] | undefined;
  let findCallerSections: (() => Promise<string[]>) | undefined;
  if (needsSync) {
    try {
      const review = await findUnreviewedSectionsForDiff(projectRoot, run);
      impactedSections = review.unreviewedSections;
      findCallerSections = review.findCallerSections;
      if (review.linkedSectionCount > 0 && impactedSections.length === 0) {
        needsSync = false;
      }
    } catch {
      impactedSections = [];
    }
  }

  if (needsSync && isRepeatedSyncReminder(projectRoot)) {
    needsSync = false;
    impactedSections = undefined;
  }
  const callerSections = needsSync ? await findCallerSections?.() : undefined;

  return {
    checkFailed,
    totalErrors,
    needsSync,
    codeLines,
    latMdLines,
    impactedSections,
    callerSections,
  };
}

export function formatStopReason({
  checkFailed,
  totalErrors,
  needsSync,
  codeLines,
  latMdLines,
  impactedSections,
  callerSections,
}: StopStatus): string | null {
  if (!checkFailed && !needsSync) return null;

  const parts: string[] = [];

  const syncMsg =
    latMdLines === 0
      ? 'The codebase has changes (' +
        codeLines +
        ' lines) but `lat.md/` was not updated.'
      : 'The codebase has changes (' +
        codeLines +
        ' lines) but `lat.md/` may not be fully in sync (' +
        latMdLines +
        ' lines changed).';

  if (checkFailed && needsSync) {
    parts.push(
      '`lat check` found errors. ' + syncMsg + ' Before finishing:',
      '',
      '1. Update `lat.md/` where changes affect behavior, architecture, tests, or plans; keep it focused on current state rather than journal/changelog notes.',
      '2. Run `lat check` until it passes.',
    );
  } else if (checkFailed) {
    parts.push(
      '`lat check` found ' +
        totalErrors +
        ' error(s). Run `lat check`, fix the errors, and repeat until it passes.',
    );
  } else {
    parts.push(
      stopSyncMessage(
        codeLines,
        latMdLines,
        impactedSections !== undefined && impactedSections.length > 0,
      ),
    );
  }

  const hasImpactedSections = !!impactedSections && impactedSections.length > 0;
  if (needsSync && hasImpactedSections) {
    const formattedSections = impactedSections
      .map((id) => `[[${id}]]`)
      .join(', ');
    parts.push('', `Sections linked to modified code: ${formattedSections}`);
  }

  if (needsSync && callerSections && callerSections.length > 0) {
    const formattedSections = callerSections
      .map((id) => `[[${id}]]`)
      .join(', ');
    parts.push(
      ...(hasImpactedSections ? [] : ['']),
      `Sections linked to callers of modified code: ${formattedSections}`,
    );
  }

  return parts.join('\n');
}

async function handleStop(): Promise<void> {
  const latDir = findLatticeDir();
  if (!latDir) return;

  // Read stdin to check if we already blocked once
  let stopHookActive = false;
  try {
    const raw = await readStdin();
    const input = JSON.parse(raw);
    stopHookActive = input.stop_hook_active ?? false;
  } catch {
    // If we can't parse stdin, treat as first attempt
  }

  const status = await getStopStatus(latDir);

  // Second pass — warn the user but don't block again
  if (stopHookActive) {
    if (status.checkFailed) {
      console.error(
        `lat check is still failing (${status.totalErrors} error(s)). Run \`lat check\` to see details.`,
      );
    }
    return;
  }

  const reason = formatStopReason(status);
  if (!reason) return;
  outputStop(reason);
}

async function handleCursorStop(): Promise<void> {
  const latDir = findLatticeDir();
  if (!latDir) return;

  const reason = formatStopReason(await getStopStatus(latDir));
  if (!reason) return;
  outputCursorStop(reason);
}

export async function hookCmd(agent: string, event?: string): Promise<void> {
  neverDownloadModelInThisProcess();
  if (agent === 'git-pre-commit' && event === undefined) {
    const { gitPreCommit } = await import('./git-hook.js');
    process.exitCode = await gitPreCommit();
    return;
  }
  if (
    (usesCommitChecks() || isManualValidationOptOut()) &&
    (((agent === 'claude' || agent === 'codex') && event === 'Stop') ||
      (agent === 'cursor' && event === 'stop'))
  )
    return;
  switch (agent) {
    case 'claude':
      switch (event) {
        case 'UserPromptSubmit':
          await handleUserPromptSubmit();
          return;
        case 'Stop':
          await handleStop();
          return;
        case 'PreToolUse':
          await handlePreToolUse(readStdin);
          return;
        case 'PostToolUse':
        case 'PostToolUseFailure':
          await handlePostToolUse('claude', event);
          return;
        default:
          console.error(
            `Unknown hook event for claude: ${event}. Supported: UserPromptSubmit, PreToolUse, Stop, PostToolUse, PostToolUseFailure`,
          );
          process.exit(1);
      }
    case 'codex':
      switch (event) {
        case 'UserPromptSubmit':
          await handleUserPromptSubmit();
          return;
        case 'Stop':
          await handleStop();
          return;
        case 'PostToolUse':
          await handlePostToolUse('codex');
          return;
        default:
          console.error(
            `Unknown hook event for codex: ${event}. Supported: UserPromptSubmit, Stop, PostToolUse`,
          );
          process.exit(1);
      }
    case 'cursor':
      switch (event) {
        case 'stop':
          await handleCursorStop();
          return;
        case 'postToolUse':
          await handleCursorPostToolUse();
          return;
        default:
          console.error(
            `Unknown hook event for cursor: ${event}. Supported: stop, postToolUse`,
          );
          process.exit(1);
      }
    case 'gemini':
      if (event === 'AfterTool') {
        const output = await geminiReadHook(await readStdin());
        process.stdout.write(JSON.stringify(output));
        return;
      }
      await handleAntigravityHook(event ?? '');
      return;
    case 'antigravity':
      await handleAntigravityHook(event ?? '');
      return;
    default:
      console.error(
        `Unknown agent: ${agent}. Supported: claude, codex, cursor, antigravity, gemini`,
      );
      process.exit(1);
  }
}
