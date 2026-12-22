import { codePlace } from '../../../src/protocol';
import type { CodeLine } from '../../../src/protocol';
import { placeParts } from '../lib';
import { CopyButton } from './CopyButton';

/** A line of code where there is room for one, see placeParts(). */
export function CodePlace({ line }: { line: CodeLine }) {
  const [name, rest] = placeParts(line);
  return (
    <>
      <span className="name">{name}</span>
      {rest && <span className="host">{rest}</span>}
    </>
  );
}

/** The app's lines on the way to a call, the innermost first. */
export function CalledFrom({ stack }: { stack: CodeLine[] }) {
  return (
    <div className="from">
      <span className="from-label">called from</span>
      <ol>
        {stack.map((line, i) => (
          // biome-ignore lint/suspicious/noArrayIndexKey: the lines of one call never change
          <li key={i}>
            <CopyButton
              className="linkbtn"
              text={codePlace(line, true)}
              label={codePlace(line)}
              title={`copy ${codePlace(line, true)}: the "go to file" of an editor takes it`}
            />
            {line.name && <span className="from-name">{line.name}</span>}
          </li>
        ))}
      </ol>
    </div>
  );
}
