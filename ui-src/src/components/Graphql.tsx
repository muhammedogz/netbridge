import { useMemo } from 'react';
import { losslessJson, prettyJson } from '../../../src/json';
import { graphqlLabel } from '../../../src/protocol';
import { contentType } from '../lib';
import type { CapturedRequest } from '../types';
import { CopyIcon } from './CopyButton';
import { JsonView } from './JsonView';

interface Operation {
  label: string;
  query?: string;
  /** As JSON text; null when a parsed copy would not be what was sent (a 64-bit id). */
  variables?: string | null;
}

/** The operations a GraphQL call sent, with their query text and variables. */
function operations(r: CapturedRequest): Operation[] {
  try {
    if (r.method === 'GET') {
      const p = new URL(r.url).searchParams;
      const vars = p.get('variables');
      return [
        {
          label: r.gql?.[0] ?? 'operation',
          query: p.get('query') ?? undefined,
          variables: vars === null ? undefined : (prettyJson(vars) ?? vars),
        },
      ];
    }
    // The body is the query then, and shown as such.
    if (contentType(r.reqHeaders) === 'application/graphql') return [{ label: r.gql?.[0] ?? 'operation' }];
    const body = r.reqBody ?? '';
    const exact = losslessJson(body) !== undefined;
    const parsed = JSON.parse(body) as unknown;
    return (Array.isArray(parsed) ? parsed : [parsed])
      .filter((op) => op && typeof op === 'object')
      .map((op) => ({
        label: graphqlLabel(op) ?? 'operation',
        query: typeof op.query === 'string' ? op.query : undefined,
        variables: op.variables === undefined ? undefined : exact ? JSON.stringify(op.variables, null, 2) : null,
      }));
  } catch {
    return [];
  }
}

/** Empty for a call that isn't GraphQL. */
export function useOperations(r: CapturedRequest): Operation[] {
  // biome-ignore lint/correctness/useExhaustiveDependencies: an entry is updated in place; these are what is read of it
  return useMemo(() => (r.gql ? operations(r) : []), [r.id, r.gql, r.reqBody]);
}

/** Each operation's name, variables and query, apart from the JSON around them. */
export function Operations({ of }: { of: Operation[] }) {
  return of.map((op, i) => (
    // biome-ignore lint/suspicious/noArrayIndexKey: operations of one call never reorder
    <div key={i} className="part gql-op">
      <h4>{op.label}</h4>
      {op.variables !== undefined && (
        <>
          <div className="part-head">
            variables
            {op.variables !== null && <CopyIcon text={op.variables} name="copy the variables" />}
          </div>
          {op.variables === null ? (
            <p className="none">They are in the JSON as sent: it has numbers that would be rounded here.</p>
          ) : (
            <JsonView key={op.variables.length} pretty={op.variables} />
          )}
        </>
      )}
      {op.query !== undefined && (
        <>
          <div className="part-head">
            query
            <CopyIcon text={op.query} name="copy the query" />
          </div>
          <pre>{op.query.trim()}</pre>
        </>
      )}
    </div>
  ));
}

/** The errors a 200 can hide. */
export function GraphqlErrors({ r }: { r: CapturedRequest }) {
  if (!r.gqlErrors) return null;
  return (
    <ul className="part gql-errors" aria-label="GraphQL errors">
      {r.gqlErrors.map((m, i) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: errors of one response never reorder
        <li key={i}>{m}</li>
      ))}
    </ul>
  );
}
