import { useMemo } from 'react';
import { fmtBytes } from '../lib';
import { counted } from '../names';
import type { CapturedRequest } from '../types';
import { CopyIcon } from './CopyButton';
import { Fold } from './Fold';

/**
 * When each piece of a body came in, as a strip with one tick per piece on
 * the time axis of the call; the shaded part is the wait for the headers.
 */
export function PiecesStrip({ r }: { r: CapturedRequest }) {
  const chunks = r.resChunks;
  if (!chunks?.length) return null;
  const end = Math.max(r.durationMs ?? 0, chunks[chunks.length - 1][0], r.ttfbMs ?? 0) || 1;
  const x = (ms: number) => `${(ms / end) * 100}%`;
  const maxBytes = Math.max(1, ...chunks.map(([, b]) => b));
  return (
    <svg className="chunk-strip" role="img" aria-label="when each piece of the body arrived">
      {r.ttfbMs != null && <rect className="chunk-wait" x="0" y="0" width={x(r.ttfbMs)} height="100%" />}
      {chunks.map(([at, bytes], i) => {
        const h = Math.max(15, Math.sqrt(bytes / maxBytes) * 100);
        return (
          // biome-ignore lint/suspicious/noArrayIndexKey: points never reorder
          <rect key={i} className="chunk" x={x(at)} y={`${100 - h}%`} width="2" height={`${h}%`}>
            <title>{`${fmtBytes(bytes)} after ${at} ms`}</title>
          </rect>
        );
      })}
    </svg>
  );
}

export interface SseEvent {
  event?: string;
  id?: string;
  data: string;
}

/** Server-sent events in a text/event-stream body (a partial last one included). */
export function parseSse(text: string): SseEvent[] {
  const out: SseEvent[] = [];
  for (const block of text.split(/\r?\n\r?\n/)) {
    const ev: SseEvent = { data: '' };
    const data: string[] = [];
    for (const line of block.split(/\r?\n/)) {
      if (!line || line.startsWith(':')) continue;
      const idx = line.indexOf(':');
      const field = idx < 0 ? line : line.slice(0, idx);
      const value = idx < 0 ? '' : line.slice(idx + 1).replace(/^ /, '');
      if (field === 'data') data.push(value);
      else if (field === 'event') ev.event = value;
      else if (field === 'id') ev.id = value;
    }
    if (data.length === 0 && ev.event === undefined) continue;
    ev.data = data.join('\n');
    out.push(ev);
  }
  return out;
}

/**
 * The text an LLM streamed, put back together from its deltas: Anthropic
 * (`delta.text`), OpenAI chat completions (`choices[].delta.content`) and the
 * OpenAI Responses API (`response.output_text.delta`). Empty for other streams.
 */
export function streamedText(events: SseEvent[]): string {
  // Several answers (`n: 2`) come mixed: each is a text of its own.
  const texts = new Map<unknown, string>();
  const add = (text: unknown, choice: unknown = 0) => {
    if (typeof text === 'string') texts.set(choice, (texts.get(choice) ?? '') + text);
  };
  for (const ev of events) {
    let d: any;
    try {
      d = JSON.parse(ev.data);
    } catch {
      continue;
    }
    if (!d || typeof d !== 'object') continue;
    if (Array.isArray(d.choices)) for (const choice of d.choices) add(choice?.delta?.content, choice?.index);
    else if (d.type === 'response.output_text.delta') add(d.delta);
    else add(d.delta?.text);
  }
  const all = [...texts].filter(([, text]) => text);
  return all.length > 1 ? all.map(([choice, text]) => `[choice ${choice}]\n${text}`).join('\n\n') : (all[0]?.[1] ?? '');
}

function oneLine(data: string): string {
  let s = data;
  try {
    s = JSON.stringify(JSON.parse(data));
  } catch {
    /* not JSON */
  }
  return s.length > 240 ? `${s.slice(0, 240)}…` : s;
}

/** Events to list; more rows than this slow the page down. */
const MAX_EVENTS = 1000;

function Events({ events }: { events: SseEvent[] }) {
  return (
    <div className="sse-events">
      {events.slice(0, MAX_EVENTS).map((ev, i) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: events never reorder
        <div key={i} className="sse-event">
          <span className="dim">{ev.event ?? 'message'}</span>
          <span className="sse-data" title={ev.data}>
            {oneLine(ev.data)}
          </span>
        </div>
      ))}
      {events.length > MAX_EVENTS && <p className="none">{events.length - MAX_EVENTS} more in the plain text</p>}
    </div>
  );
}

/** A text/event-stream body: the text a model streamed, with the events behind a fold, or just the events. */
export function SseBody({ text }: { text: string }) {
  const events = useMemo(() => parseSse(text), [text]);
  const assembled = useMemo(() => streamedText(events), [events]);
  if (!assembled) return <Events events={events} />;
  return (
    <>
      <div className="part-head">
        streamed text
        <CopyIcon text={assembled} name="copy the streamed text" />
      </div>
      <p className="sse-text">{assembled}</p>
      <Fold label={counted(events.length, 'raw event')}>
        <Events events={events} />
      </Fold>
    </>
  );
}
