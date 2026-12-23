import { cacheText } from '../../../src/protocol';
import type { CapturedRequest } from '../types';

/** A call that Next.js answered without sending it, in the lists. */
export function CacheTag({ r }: { r: Pick<CapturedRequest, 'cache' | 'cacheReason'> }) {
  if (!r.cache) return null;
  return (
    <span className="tag cache" title={cacheText(r)}>
      {r.cache === 'hit' ? 'cached' : 'shared'}
    </span>
  );
}
