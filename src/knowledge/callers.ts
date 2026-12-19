// Caller lookup through an external knowledge store that supports the
// 'callers' operation. Fails open: any problem gives no callers.
import { isAbsolute, win32 } from 'node:path';
import { readExternalStoreConfigs, runStoreCommand } from './external.js';

export type CodeSymbol = { file: string; name: string };
export type Caller = { file: string; name: string; line: number };

export type FindCallersOptions = {
  /** How many call levels to follow. Default 1. */
  depth?: number;
  /** Federation time left, in milliseconds. */
  remainingMs?: number;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object';
}

function isCodeSymbol(value: unknown): value is CodeSymbol {
  return (
    isRecord(value) &&
    typeof value.file === 'string' &&
    typeof value.name === 'string'
  );
}

function isInsideProject(file: string): boolean {
  return (
    !isAbsolute(file) &&
    !win32.isAbsolute(file) &&
    !file.split(/[\\/]/).includes('..')
  );
}

function isCaller(value: unknown): value is Caller {
  return (
    isCodeSymbol(value) &&
    typeof (value as Record<string, unknown>).line === 'number' &&
    isInsideProject(value.file)
  );
}

type CallersLookup =
  | { status: 'ok'; callers: Map<string, Caller[]> }
  | { status: 'unconfigured' | 'unavailable' };

async function readCallers(
  projectRoot: string,
  symbols: CodeSymbol[],
  options: FindCallersOptions,
  strict: boolean,
): Promise<CallersLookup> {
  const store = readExternalStoreConfigs().find((config) =>
    config.operations.includes('callers'),
  );
  if (!store) return { status: 'unconfigured' };
  const stdout = await runStoreCommand(
    store,
    { operation: 'callers', projectRoot, symbols, depth: options.depth ?? 1 },
    options.remainingMs,
  );
  if (stdout === null) return { status: 'unavailable' };
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    return { status: 'unavailable' };
  }
  if (!Array.isArray(parsed)) return { status: 'unavailable' };
  const callers = new Map<string, Caller[]>();
  for (const entry of parsed) {
    if (!isRecord(entry) || !isCodeSymbol(entry.symbol)) continue;
    if (!Array.isArray(entry.callers)) continue;
    const { file, name } = entry.symbol;
    const valid = entry.callers.filter(isCaller);
    if (strict) {
      if (
        !symbols.some((symbol) => symbol.file === file && symbol.name === name)
      )
        continue;
      if (entry.callers.length && !valid.length) continue;
    }
    callers.set(`${file}#${name}`, valid);
  }
  if (strict && parsed.length > 0 && callers.size === 0)
    return { status: 'unavailable' };
  return { status: 'ok', callers };
}

export function lookupCallers(
  projectRoot: string,
  symbols: CodeSymbol[],
  options: FindCallersOptions = {},
): Promise<CallersLookup> {
  return readCallers(projectRoot, symbols, options, true);
}

/** Older consumers use a best-effort map and omit provider failures. */
export async function findCallers(
  projectRoot: string,
  symbols: CodeSymbol[],
  options: FindCallersOptions = {},
): Promise<Map<string, Caller[]>> {
  const result = await readCallers(projectRoot, symbols, options, false);
  return result.status === 'ok' ? result.callers : new Map();
}
