import { useState } from 'react';
import type { MockRule } from '../../../src/protocol';
import { mockText } from '../lib';
import { sentence } from '../paneText';
import { canMock } from '../rowMenu';
import type { CapturedRequest } from '../types';

/** What a mock rule did to a call, with a way to the rule. */
export function MockNote({ r, onRule }: { r: CapturedRequest; onRule: (rule: MockRule) => void }) {
  const [error, setError] = useState('');
  if (!r.mocked) return null;
  const show = async () => {
    try {
      const rules = (await (await fetch('/api/mocks')).json()) as MockRule[];
      const rule = rules.find(({ id }) => id === r.mocked);
      if (rule) onRule(rule);
      else setError('This rule is gone.');
    } catch {
      setError("netbridge can't be reached.");
    }
  };
  return (
    <p className="pane-note mocked">
      {sentence(mockText(r))}{' '}
      {error ? (
        <span role="status">{error}</span>
      ) : (
        canMock(r) && (
          <button type="button" className="quiet link" onClick={show}>
            Show the rule
          </button>
        )
      )}
    </p>
  );
}
