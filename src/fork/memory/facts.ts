import { createHash } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { projectPath, type MemoryScope } from './scope.js';

type FileRef = { path: string; revision: string };
const statuses = [
  'open',
  'in_progress',
  'closed',
  'blocked',
  'deferred',
] as const;
export type Observation =
  | ({ kind: 'file' } & FileRef)
  | ({ kind: 'symbol'; symbol: string } & FileRef)
  | { kind: 'section'; section: string; revision: string }
  | { kind: 'issue'; issue: string; status: (typeof statuses)[number] }
  | ({
      kind: 'exit';
      exitCode: number | null;
      errorKey?: string;
    } & Partial<FileRef>)
  | ({ kind: 'test'; outcome: 'pass' | 'fail' | 'skip' | 'unknown' } & FileRef);

export type Fact = Observation & {
  version: 1;
  scope: string;
  provider: 'codex' | 'claude' | 'git' | 'beads';
  recipient: string;
  eventId: string;
  observedAt: number;
};

function projectFile(scope: MemoryScope, path: string): Buffer | null {
  try {
    if (projectPath(scope, path) !== path) return null;
    const file = join(scope.root, path);
    if (statSync(file).size > 4 * 1024 * 1024) return null;
    return readFileSync(file);
  } catch {
    return null;
  }
}

export function fileRevision(scope: MemoryScope, path: string): string | null {
  const file = projectFile(scope, projectPath(scope, path) ?? '');
  return file ? createHash('sha256').update(file).digest('hex') : null;
}

function sectionExists(scope: MemoryScope, section: string): boolean {
  if (typeof section !== 'string' || section.length > 512) return false;
  const [path, ...headings] = section.split('#');
  if (
    !path.startsWith('lat.md/') ||
    !headings.length ||
    headings.some((s) => !s)
  )
    return false;
  const text = projectFile(scope, path + '.md')?.toString();
  if (!text) return false;
  // Admit plain ATX headings only. Stop at constructs that require a
  // Markdown parser so an example cannot become a shared identifier.
  const chain: string[] = [];
  const expected = headings.join('#');
  for (const line of text.split(/\r?\n/)) {
    if (/^\s*(?:\x60{3}|~{3}|<|---)/.test(line)) return false;
    const match = /^(#{1,6})[ \t]+(.+)$/.exec(line);
    if (!match) continue;
    const heading = match[2].trim();
    if (!/^[\p{L}\p{N} .(),:/_-]+$/u.test(heading)) return false;
    chain.splice(match[1].length - 1, chain.length, heading);
    if (chain.join('#') === expected) return true;
  }
  return false;
}

function matches(value: unknown, pattern: RegExp): boolean {
  return typeof value === 'string' && pattern.test(value);
}

function validObservation(scope: MemoryScope, o: Observation): boolean {
  const only = (...keys: string[]) =>
    Object.keys(o).every((k) => k === 'kind' || keys.includes(k));
  const file = () =>
    'path' in o &&
    typeof o.path === 'string' &&
    o.path.length <= 512 &&
    projectPath(scope, o.path) === o.path;
  if ('revision' in o && !matches(o.revision, /^[a-f0-9]{7,64}$/)) return false;
  if (o.kind !== 'issue' && o.kind !== 'exit' && !('revision' in o))
    return false;
  switch (o.kind) {
    case 'file':
      return only('path', 'revision') && file();
    case 'symbol': {
      if (
        !only('path', 'revision', 'symbol') ||
        !file() ||
        typeof o.symbol !== 'string' ||
        o.symbol.length > 128 ||
        !/^[a-zA-Z_$][\w$]*$/.test(o.symbol) ||
        !/\.[cm]?[jt]s$/.test(o.path)
      )
        return false;
      const text = projectFile(scope, o.path)?.toString();
      if (!text) return false;
      // Synchronous sharing admits only a leading declaration. Review uses
      // the full asynchronous parser for nested and other language symbols.
      const name =
        /^\s*(?:export\s+(?:default\s+)?)?(?:(?:async\s+)?function|class|const)\s+([\w$]+)(?=\s*[({=])/.exec(
          text,
        )?.[1];
      return name === o.symbol;
    }
    case 'section':
      return only('section', 'revision') && sectionExists(scope, o.section);
    case 'issue':
      return (
        only('issue', 'status') &&
        matches(o.issue, /^[a-z0-9][\w-]*-[a-z0-9]+(?:\.\d+)*$/i) &&
        o.issue.length <= 128 &&
        statuses.includes(o.status)
      );
    case 'test':
      return (
        only('path', 'revision', 'outcome') &&
        file() &&
        ['pass', 'fail', 'skip', 'unknown'].includes(o.outcome)
      );
    case 'exit':
      return (
        only('path', 'revision', 'exitCode', 'errorKey') &&
        (o.exitCode === null ||
          (Number.isInteger(o.exitCode) &&
            o.exitCode >= 0 &&
            o.exitCode <= 255)) &&
        (!('errorKey' in o) || matches(o.errorKey, /^[A-Z][A-Z0-9_]{1,63}$/)) &&
        ('path' in o ? file() && 'revision' in o : !('revision' in o))
      );
    default:
      return false;
  }
}

export function validateFact(scope: MemoryScope, input: unknown): Fact | null {
  if (
    !input ||
    typeof input !== 'object' ||
    Object.getPrototypeOf(input) !== Object.prototype
  )
    return null;
  const {
    version,
    scope: key,
    recipient,
    provider,
    eventId,
    observedAt,
    ...observation
  } = input as Fact;
  if (
    version !== 1 ||
    !Number.isSafeInteger(observedAt) ||
    observedAt < 0 ||
    observedAt > 8.64e15 ||
    !matches(eventId, /^[\w.:-]{1,128}$/)
  )
    return null;
  if (provider === 'git' || provider === 'beads') {
    if (
      key !== scope.projectKey ||
      recipient !== provider ||
      observation.kind !== (provider === 'git' ? 'file' : 'issue')
    )
      return null;
  } else if (
    (provider !== 'claude' && provider !== 'codex') ||
    provider !== scope.provider ||
    key !== scope.key ||
    !matches(recipient, /^[a-f0-9]{64}$/)
  )
    return null;
  if (!validObservation(scope, observation)) return null;
  return {
    ...observation,
    version,
    scope: key,
    provider,
    recipient,
    eventId,
    observedAt,
  };
}

function createFact(
  scope: MemoryScope,
  provider: Fact['provider'],
  eventId: string,
  observedAt: number,
  observation: Observation,
): Fact | null {
  const project = provider === 'git' || provider === 'beads';
  const origin = {
    version: 1,
    scope: project ? scope.projectKey : scope.key,
    provider,
    recipient: project ? provider : scope.recipient,
    eventId,
    observedAt,
  };
  if (
    !observation ||
    typeof observation !== 'object' ||
    Object.keys(origin).some((k) => k in observation)
  )
    return null;
  return validateFact(scope, { ...origin, ...observation });
}

export function makeFact(
  scope: MemoryScope,
  eventId: string,
  observedAt: number,
  observation: Observation,
): Fact | null {
  return scope.provider === 'cli'
    ? null
    : createFact(scope, scope.provider, eventId, observedAt, observation);
}

export function makeProjectFact(
  scope: MemoryScope,
  provider: 'git' | 'beads',
  eventId: string,
  observedAt: number,
  observation: Observation,
): Fact | null {
  return createFact(scope, provider, eventId, observedAt, observation);
}

export function factId(fact: Fact): string {
  const { scope, provider, recipient, eventId, kind } = fact;
  return createHash('sha256')
    .update(JSON.stringify([scope, provider, recipient, eventId, kind]))
    .digest('hex');
}

export function factSubjects(fact: Fact): string[] {
  switch (fact.kind) {
    case 'file':
    case 'test':
      return [fact.path];
    case 'symbol':
      return [fact.path, fact.path + '#' + fact.symbol];
    case 'section':
      return [fact.section];
    case 'issue':
      return [fact.issue];
    case 'exit':
      return [fact.path, fact.errorKey].filter((s): s is string => !!s);
  }
}
