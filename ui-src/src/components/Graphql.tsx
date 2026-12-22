import { useMemo } from 'react';
import { losslessJson, prettyJson } from '../../../src/json';
import { graphqlLabel } from '../../../src/protocol';
import type { CapturedRequest } from '../types';
import { CopyButton } from './CopyButton';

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

/** Request tab: each operation's name, variables and query, apart from the JSON around them. */
export function GraphqlRequest({ r }: { r: CapturedRequest }) {
  // biome-ignore lint/correctness/useExhaustiveDependencies: an entry is updated in place; these are what is read of it
  const ops = useMemo(() => (r.gql ? operations(r) : []), [r.id, r.gql, r.reqBody]);
  if (ops.length === 0) return null;
  return (
    <div className="section">
      <div className="sec-head">
        <h3>graphql</h3>
      </div>
      {ops.map((op, i) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: operations of one call never reorder
        <div key={i} className="gql-op">
          <div className="gql-name">{op.label}</div>
          {op.variables !== undefined && (
            <>
              <div className="sec-head">
                <span className="modal-label">variables</span>
                {op.variables !== null && <CopyButton text={op.variables} />}
              </div>
              <pre>{op.variables ?? '(in the body below: it has numbers that would be rounded here)'}</pre>
            </>
          )}
          {op.query !== undefined && (
            <>
              <div className="sec-head">
                <span className="modal-label">query</span>
                <CopyButton text={op.query} />
              </div>
              <pre>{op.query.trim()}</pre>
            </>
          )}
        </div>
      ))}
    </div>
  );
}

/** Response tab: the errors a 200 can hide. */
export function GraphqlErrors({ r }: { r: CapturedRequest }) {
  if (!r.gqlErrors) return null;
  return (
    <div className="section">
      <div className="sec-head">
        <h3>graphql errors</h3>
      </div>
      <ul className="gql-errors">
        {r.gqlErrors.map((m, i) => (
          // biome-ignore lint/suspicious/noArrayIndexKey: errors of one response never reorder
          <li key={i}>{m}</li>
        ))}
      </ul>
    </div>
  );
}
