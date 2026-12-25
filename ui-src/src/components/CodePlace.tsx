import { codePlace } from '../../../src/protocol';
import type { CodeLine } from '../../../src/protocol';
import { CopyButton } from './CopyButton';

/** The app's lines on the way to a call, the innermost first. A click copies one. */
export function CalledFrom({ stack }: { stack: CodeLine[] }) {
  return (
    <ol className="pane-stack" aria-label="called from">
      {stack.map((line, i) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: the lines of one call never change
        <li key={i}>
          <CopyButton
            className="quiet"
            text={codePlace(line, true)}
            label={codePlace(line)}
            title={`copy ${codePlace(line, true)}: the "go to file" of an editor takes it`}
          />
          {line.name && <span className="dim">{line.name}</span>}
        </li>
      ))}
    </ol>
  );
}
