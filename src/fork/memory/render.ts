import {
  quoteUntrusted,
  UNTRUSTED_NOTICE,
} from '@plebeiantech/lat.md-core/untrusted';
import { truncateToUtf8Bytes } from '../../cli/fork-prompt-search.js';
import type { Evidence } from './delivery.js';
import type { Fact } from './facts.js';

function describe(fact: Fact, historical: boolean): string {
  if (
    'revision' in fact &&
    fact.revision !== undefined &&
    !/^[a-f0-9]{7,64}$/.test(fact.revision)
  )
    return '';
  switch (fact.kind) {
    case 'file':
      return `file changed ${quoteUntrusted(fact.path)} @${fact.revision.slice(0, 12)}`;
    case 'section':
      return `section ${quoteUntrusted(fact.section)} @${fact.revision.slice(0, 12)}`;
    case 'symbol':
      return `symbol ${quoteUntrusted(fact.path + '#' + fact.symbol)} @${fact.revision.slice(0, 12)}`;
    case 'issue':
      if (
        !['open', 'in_progress', 'closed', 'blocked', 'deferred'].includes(
          fact.status,
        )
      )
        return '';
      return `issue ${quoteUntrusted(fact.issue)} ${fact.status}`;
    case 'exit':
      if (fact.exitCode !== null && !Number.isSafeInteger(fact.exitCode))
        return '';
      if (
        fact.errorKey !== undefined &&
        !/^[A-Z][A-Z0-9_]{1,63}$/.test(fact.errorKey)
      )
        return '';
      return [
        `exit ${fact.exitCode ?? 'unknown'}`,
        fact.errorKey,
        fact.path && quoteUntrusted(fact.path),
      ]
        .filter(Boolean)
        .join(' ');
    case 'test':
      if (!['pass', 'fail', 'skip', 'unknown'].includes(fact.outcome))
        return '';
      // Transcript test digests identify executions, not file contents.
      return `test ${fact.outcome} ${quoteUntrusted(fact.path)}${historical ? '' : ' @' + fact.revision.slice(0, 12)}`;
  }
}

function line(item: Evidence): string {
  if (!('fact' in item)) {
    if (
      item.target.length > 240 ||
      !/^[\p{L}\p{N} /._#\-]+$/u.test(item.target) ||
      !/^[a-f0-9]{7,64}$/.test(item.revision) ||
      !Number.isSafeInteger(item.line) ||
      item.line < 1
    )
      return '';
    return `lat review ${quoteUntrusted(item.target)} @${item.revision.slice(0, 12)} ${item.test ? 'test' : 'section'} ${quoteUntrusted(item.section)} ${quoteUntrusted(item.path + ':' + item.line)}`;
  }
  const { fact, historyId } = item;
  if (historyId && !item.authorized?.()) return '';
  const description = describe(fact, !!historyId);
  if (
    !description ||
    !['codex', 'claude', 'beads', 'git'].includes(fact.provider) ||
    !Number.isFinite(new Date(fact.observedAt).getTime())
  )
    return '';
  const reference =
    historyId && /^(codex|claude|git|beads)_[a-f0-9]{64}$/.test(historyId)
      ? ` (lat history read ${historyId})`
      : '';
  return `${fact.provider} ${new Date(fact.observedAt).toISOString()} ${description}${reference}`;
}

export function renderEvidence(
  items: Evidence[],
  maxBytes: number,
): { text: string; ids: string[] } {
  const ids: string[] = [];
  let text = UNTRUSTED_NOTICE;
  if (!Number.isSafeInteger(maxBytes) || maxBytes <= Buffer.byteLength(text))
    return { text: '', ids };
  for (const item of items) {
    const row = line(item);
    if (!row) continue;
    const remaining = maxBytes - Buffer.byteLength(text) - 1;
    if (truncateToUtf8Bytes(row, remaining) !== row) continue;
    text += '\n' + row;
    ids.push(item.id);
  }
  return { text: ids.length ? text : '', ids };
}
