import { mockText } from '../lib';
import type { CapturedRequest } from '../types';

/** What a mock rule did to a call, in the lists. */
export function MockTag({ r }: { r: Pick<CapturedRequest, 'mocked' | 'mockAction'> }) {
  if (!r.mocked) return null;
  return (
    <span className="tag mock" title={mockText(r)}>
      {r.mockAction === 'delay' ? 'delayed' : r.mockAction === 'fail' ? 'mock fail' : 'mock'}
    </span>
  );
}
