/** What the menu of a row offers, which depends on what the entry is. */
import { findMock } from '../../src/protocol';
import type { MockRule } from '../../src/protocol';
import { hidingTerm, termText } from './filter';
import { isGrpcCall } from './lib';
import type { CapturedRequest } from './types';

export type RowAction = 'copy' | 'agent' | 'compare' | 'resend' | 'edit' | 'mock500' | 'mock' | 'unmock' | 'hide' | 'only' | 'download';

export interface RowItem {
  action: RowAction;
  label: string;
  /** Only netbridge can do it, and not after it has stopped. */
  live?: true;
}

/** The rule that answers the next call like this one, if it is one that rules apply to. */
export function mockOf(r: CapturedRequest, rules: readonly MockRule[]): MockRule | undefined {
  return canMock(r) ? findMock(rules, r.method, r.url) : undefined;
}

let readOnly = false;

/** Said once, before anything is drawn: this netbridge is shared, and has nothing sent or mocked from here. */
export function setReadOnly(on: boolean): void {
  readOnly = on;
}

/** Whether netbridge can send it again: it has the HTTP of a call, but no gRPC client. */
export const canResend = (r: CapturedRequest) => !readOnly && r.source !== 'inbound' && r.source !== 'grpc';
export const canMock = (r: CapturedRequest) => !readOnly && !['inbound', 'replay', 'http2', 'grpc'].includes(r.source);

/** The call that is open next to the list, if `r` is another one: the two can be compared. */
export const openCallFor = (r: CapturedRequest, open: CapturedRequest | null) => (open && open.source !== 'inbound' && open.id !== r.id ? open : null);

/**
 * The items in groups. `grouped`: a request stands above its calls, and those would keep it in the list.
 * `open`: the entry next to the list.
 */
export function rowItems(r: CapturedRequest, rules: readonly MockRule[], grouped = false, open: CapturedRequest | null = null): RowItem[][] {
  const inbound = r.source === 'inbound';
  const groups: (RowItem | false)[][] = [
    [
      { action: 'copy', label: inbound ? 'Copy with its calls' : isGrpcCall(r) ? 'Copy as grpcurl' : 'Copy as cURL' },
      { action: 'agent', label: 'Copy for an agent' },
    ],
    [!inbound && { action: 'compare', label: openCallFor(r, open) ? 'Compare with the open call' : 'Compare…' }],
    [
      canResend(r) && { action: 'resend', label: 'Resend', live: true },
      canResend(r) && { action: 'edit', label: 'Edit and resend…', live: true },
    ],
    [
      canMock(r) && (mockOf(r, rules) ? { action: 'unmock', label: 'Turn its mock off', live: true } : { action: 'mock500', label: 'Mock as 500', live: true }),
      canMock(r) && { action: 'mock', label: 'Mock with a response…', live: true },
    ],
    [
      !(inbound && grouped) && { action: 'hide', label: inbound ? 'Hide requests like this' : 'Hide calls like this' },
      !inbound && { action: 'only', label: 'Only this host' },
    ],
    [{ action: 'download', label: 'Download' }],
  ];
  return groups.map((group) => group.filter((item) => item !== false)).filter((group) => group.length > 0);
}

/** What hiding an entry says: a filter leaves the waterfall of a request whole. */
export function hiddenText(r: CapturedRequest, bothTabs: boolean): string {
  const what = termText(hidingTerm(r));
  if (!bothTabs) return `Hidden: ${what}`;
  if (r.source === 'inbound') return `Hidden from the list: ${what}`;
  return `Hidden from the list: ${what}.${r.parentId ? ' The request that made it still shows it.' : ''}`;
}
