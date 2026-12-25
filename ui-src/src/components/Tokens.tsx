import { claimTime, type DecodedToken, decodeJwt } from '../../../src/protocol';
import { tokenTitle } from '../paneText';
import { CopyButton } from './CopyButton';
import { Fold, Pairs } from './Fold';

/** A token and where it was found: a header, or a field of the response body. */
export interface FoundToken {
  where: string;
  jose: Record<string, unknown>;
  claims: Record<string, unknown>;
}

export function fromHeaders(tokens: DecodedToken[] | undefined): FoundToken[] {
  return (tokens ?? []).map((t) => ({ where: t.scheme ? `${t.header}: ${t.scheme}` : t.header, jose: t.jose, claims: t.claims }));
}

const MAX_BODY_TOKENS = 5;
/** Levels of a JSON body to look through. */
const MAX_DEPTH = 50;

/** JWTs in a JSON body (`access_token`, `id_token`, …), or anywhere in a text one. */
export function tokensInBody(body: string | undefined, encoding: string | undefined): FoundToken[] {
  if (!body || encoding === 'base64' || !body.includes('eyJ')) return [];
  const out: FoundToken[] = [];
  const add = (where: string, value: string) => {
    if (out.length >= MAX_BODY_TOKENS) return;
    const d = decodeJwt(value);
    if (d) out.push({ where, ...d });
  };
  let json: unknown;
  try {
    json = JSON.parse(body);
  } catch {
    for (const m of body.matchAll(/eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]*/g)) add('body', m[0]);
    return out;
  }
  const walk = (v: unknown, path: string, depth: number) => {
    if (typeof v === 'string') add(path || 'body', v);
    else if (depth > MAX_DEPTH || out.length >= MAX_BODY_TOKENS) return;
    else if (Array.isArray(v)) {
      for (const [i, x] of v.entries()) walk(x, `${path}[${i}]`, depth + 1);
    } else if (v && typeof v === 'object') {
      for (const [k, x] of Object.entries(v)) walk(x, path ? `${path}.${k}` : k, depth + 1);
    }
  };
  walk(json, '', 0);
  return out;
}

/** Claims that say the most, ahead of the others. */
const FIRST = ['iss', 'sub', 'aud', 'azp', 'client_id', 'scope', 'scp', 'iat', 'nbf', 'exp'];
const TIMES = ['iat', 'nbf', 'exp'] as const;

/** The claims of a token to read: times as dates, the telling ones first. */
export function claimRows({ claims, jose }: FoundToken): [string, string][] {
  const names = [...FIRST.filter((k) => claims[k] !== undefined), ...Object.keys(claims).filter((k) => !FIRST.includes(k))];
  const signed = [jose.alg, jose.typ, jose.kid && `kid ${jose.kid}`].filter(Boolean).join(', ');
  return [
    ...names.map((k): [string, string] => {
      const time = TIMES.find((t) => t === k);
      const at = time && claimTime(claims, time);
      const value = claims[k];
      return [k, at !== undefined ? new Date(at).toISOString() : typeof value === 'string' ? value : JSON.stringify(value)];
    }),
    ...(signed ? [['signed', signed] as [string, string]] : []),
  ];
}

/** Decoded JWTs, each a line that says whether it was valid at the time of the call, with its claims behind it. */
export function TokenFolds({ tokens, at }: { tokens: FoundToken[]; at: number }) {
  return tokens.map((t, i) => {
    const { text, bad } = tokenTitle(t, at);
    return (
      // biome-ignore lint/suspicious/noArrayIndexKey: tokens of one entry never reorder
      <Fold key={i} label={text} bad={bad}>
        <Pairs of={claimRows(t)} />
        <p className="none">
          Decoded, not verified. <CopyButton className="quiet link" text={() => JSON.stringify(t.claims, null, 2)} label="Copy the claims" />
        </p>
      </Fold>
    );
  });
}
