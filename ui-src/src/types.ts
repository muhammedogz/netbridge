import type { Entry, InboundKind } from '../../src/protocol';

export type { ViewConfig } from '../../src/protocol';

/**
 * An entry as the UI keeps it: `seq` orders rows by first sighting; the rest
 * is derived from its headers and bodies as they arrive.
 */
export type CapturedRequest = Entry & {
  seq: number;
  /** Counts the changes to the entry, which is the same object throughout. */
  rev: number;
  gql?: string[];
  gqlErrors?: string[];
  kind?: InboundKind;
  /** Bytes of the response body, see responseSize(). */
  size?: number;
  /** The list is paused, and a call that it made since isn't shown yet. */
  callsWait?: boolean;
};
