import { claimTime, type DecodedToken, decodeJwt, startedAt, tokenTiming } from '../../../src/protocol';
import type { CapturedRequest } from '../types';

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

/** What was wrong with a request's tokens when the call went out, or null. */
export function staleToken(r: CapturedRequest): string | null {
  const at = startedAt(r);
  for (const t of r.reqTokens ?? []) {
    const bad = tokenTiming(t.claims, at)?.bad;
    if (bad) return bad;
  }
  return null;
}

// Claims worth a row of their own; the rest are in the full JSON.
const KEY_CLAIMS = ['iss', 'sub', 'aud', 'azp', 'client_id', 'scope', 'scp', 'typ', 'htm', 'htu', 'jti'];

function show(v: unknown): string {
  return typeof v === 'string' ? v : JSON.stringify(v);
}

function TokenCard({ t, at }: { t: FoundToken; at: number }) {
  const timing = tokenTiming(t.claims, at);
  const times = (['iat', 'nbf', 'exp'] as const)
    .map((k) => [k, claimTime(t.claims, k)] as const)
    .filter(([, v]) => v != null);
  return (
    <div className="token">
      <div className="token-head">
        <span className="token-where">{t.where}</span>
        <span className="token-jose">
          {[t.jose.alg, t.jose.typ, t.jose.kid ? `kid ${t.jose.kid}` : ''].filter(Boolean).join(' · ')}
        </span>
        {timing && <span className={`badge${timing.bad ? ' bad' : ''}`}>{timing.text}</span>}
      </div>
      <div className="kv">
        {KEY_CLAIMS.filter((k) => t.claims[k] !== undefined).map((k) => (
          <span key={k} style={{ display: 'contents' }}>
            <span className="k">{k}</span>
            <span className="v">{show(t.claims[k])}</span>
          </span>
        ))}
        {times.map(([k, v]) => (
          <span key={k} style={{ display: 'contents' }}>
            <span className="k">{k}</span>
            <span className="v">{new Date(v as number).toISOString()}</span>
          </span>
        ))}
      </div>
      <details>
        <summary>all claims</summary>
        <pre>{JSON.stringify(t.claims, null, 2)}</pre>
      </details>
    </div>
  );
}

/** Decoded JWTs, with their validity at the time of the call. */
export function TokensSection({ tokens, at, title }: { tokens: FoundToken[]; at: number; title: string }) {
  if (tokens.length === 0) return null;
  return (
    <div className="section">
      <div className="sec-head">
        <h3>{title}</h3>
        <span className="token-note">decoded, not verified</span>
      </div>
      {tokens.map((t, i) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: tokens of one entry never reorder
        <TokenCard key={i} t={t} at={at} />
      ))}
    </div>
  );
}
