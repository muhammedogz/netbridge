import { useMemo, useRef, useState } from 'react';
import { foldable, foldedBelow, jsonLines, lineTokens, visibleLines } from '../jsonView';

/** Height of a line in px: `.jsonview .jl` in styles.css. */
const LINE = 16;
/** Up to this many lines are all in the page, so the browser's find sees them. */
const ALL_DRAWN = 2000;
/** Lines drawn past the visible ones on each side when there are more. */
const OVERSCAN = 40;
/** A body longer than this many lines opens with each item of its lists folded. */
const FOLD_FROM = 400;
/** Longest first item a shut block shows. */
const PREVIEW = 60;

function Line({ text }: { text: string }) {
  return (
    <>
      {lineTokens(text).map((t, i) =>
        t.kind === 'punct' ? (
          t.text
        ) : (
          // biome-ignore lint/suspicious/noArrayIndexKey: tokens of one line never reorder
          <span key={i} className={`j-${t.kind}`}>
            {t.text}
          </span>
        )
      )}
    </>
  );
}

/**
 * A JSON body, coloured, with blocks that fold. Long ones draw only the
 * lines in view. `pretty` is prettyJson()'s text, so nothing in it differs
 * from what was sent but the line breaks.
 */
export function JsonView({ pretty, truncated }: { pretty: string; truncated?: boolean }) {
  const model = useMemo(() => jsonLines(pretty), [pretty]);
  const [folded, setFolded] = useState<ReadonlySet<number>>(() =>
    model.lines.length > FOLD_FROM ? foldedBelow(model, 2) : new Set()
  );
  const shown = useMemo(() => visibleLines(model, folded), [model, folded]);
  const boxRef = useRef<HTMLDivElement>(null);
  const [view, setView] = useState({ top: 0, height: 420 });

  const all = shown.length <= ALL_DRAWN;
  const first = all ? 0 : Math.max(0, Math.floor(view.top / LINE) - OVERSCAN);
  const last = all ? shown.length : Math.min(shown.length, Math.ceil((view.top + view.height) / LINE) + OVERSCAN);
  const nested = useMemo(() => foldedBelow(model, 1).size > 0, [model]);

  const toggle = (i: number) =>
    setFolded((f) => {
      const next = new Set(f);
      if (next.has(i)) next.delete(i);
      else next.add(i);
      return next;
    });

  const rows = [];
  for (let k = first; k < last; k++) {
    const i = shown[k];
    const text = model.lines[i];
    const canFold = foldable(model, i);
    const shut = canFold && folded.has(i);
    const end = shut ? model.lines[model.close[i]].trimStart() : '';
    const n = model.items[i];
    const what = text.endsWith('[') ? (n === 1 ? 'item' : 'items') : n === 1 ? 'key' : 'keys';
    // A shut block shows its first item, when that is short: `{ "id": "prd_0", … 7 keys }`.
    const head = shut ? model.lines[i + 1].trimStart() : '';
    const preview = head.length <= PREVIEW && !/[[{]$/.test(head) ? head : '';
    rows.push(
      <div key={i} className="jl">
        {canFold ? (
          <button
            type="button"
            className="fold"
            aria-expanded={!shut}
            aria-label={`${shut ? 'unfold' : 'fold'} ${n} ${what}`}
            onClick={() => toggle(i)}
          >
            {shut ? '▸' : '▾'}
          </button>
        ) : (
          <span className="fold" />
        )}
        <Line text={text} />
        {shut && (
          <>
            {preview && (
              <>
                {' '}
                <Line text={preview} />
              </>
            )}
            <button type="button" className="j-more" tabIndex={-1} onClick={() => toggle(i)}>
              {n} {what}
            </button>
            <Line text={end} />
          </>
        )}
      </div>
    );
  }

  return (
    <div className="jsonbox">
      {nested && (
        <div className="json-tools">
          <button type="button" className="iconbtn" onClick={() => setFolded(foldedBelow(model, 1))}>
            fold all
          </button>
          <button type="button" className="iconbtn" disabled={folded.size === 0} onClick={() => setFolded(new Set())}>
            unfold all
          </button>
        </div>
      )}
      <div
        className="jsonview"
        ref={boxRef}
        onScroll={() => {
          const el = boxRef.current;
          if (el && !all) setView({ top: el.scrollTop, height: el.clientHeight });
        }}
      >
        <div
          className="jlines"
          style={{
            paddingTop: first * LINE,
            height: shown.length * LINE + (truncated ? LINE : 0),
            minWidth: `calc(${model.widest + 12}ch + 28px)`,
          }}
        >
          {rows}
          {truncated && last === shown.length && <div className="jl j-cut">… cut off here</div>}
        </div>
      </div>
    </div>
  );
}
