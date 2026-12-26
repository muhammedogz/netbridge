/**
 * One call, told to the collector as it goes on. For what can go both ways at
 * once and for hours, as the streams of HTTP/2 and gRPC do: what has come and
 * gone so far is shown while the call is still open.
 */
import { processEnded } from '../protocol';
import type { NetbridgeEvent } from '../protocol';
import { callSite } from './callsite';
import { cancelLater, later, now } from './clock';
import { currentParent } from './context';
import { ChunkTimeline, emit, nextId } from './shared';
import type { CapturedEvent } from './shared';
import { atExit } from './transport';

type Fields = Partial<CapturedEvent>;

/** Most calls are over by then, and take two events: one for the request, one for the rest. */
const PATIENCE_MS = 100;
/** Time between two looks at a body that keeps growing, and what each byte in it adds: 1 MiB is sent every 11 s. */
const LOOK_MS = 500;
const LOOK_MS_PER_BYTE = 0.01;

export class Call {
  private readonly base: Pick<NetbridgeEvent, 'id' | 'pid' | 'source' | 'method' | 'url'>;
  private readonly start = now();
  private readonly parentId = currentParent();
  private readonly timeline = new ChunkTimeline(this.start);
  private readonly forget: () => void;
  /** Which side has something new since the last event. */
  private news = { request: true, response: false };
  private timer: NodeJS.Timeout | undefined;
  private received = 0;
  private answered: Fields = {};
  private settled = false;

  constructor(
    base: Pick<NetbridgeEvent, 'source' | 'method' | 'url'>,
    /** What there is of the request, and of the response's body. */
    private readonly read: { request(): Fields; response(): Fields },
    private readonly stack = callSite()
  ) {
    this.base = { id: nextId(), pid: process.pid, ...base };
    this.forget = atExit(() => this.end(processEnded(this.answered)));
    this.showIn(PATIENCE_MS);
  }

  /** Whether the server has answered. */
  get hasStatus(): boolean {
    return this.answered.status !== undefined;
  }

  /** There is more to the request. `complete`: and that was all. */
  sent(complete = false): void {
    this.news.request = true;
    if (complete) this.show();
    else this.showIn(LOOK_MS);
  }

  /** The response began, or there is more to say about it. */
  answer(fields: Fields): void {
    if (!this.hasStatus && fields.status !== undefined) this.answered.ttfbMs = now() - this.start;
    Object.assign(this.answered, fields);
    this.news.response = true;
    this.showIn(PATIENCE_MS);
  }

  /** A piece of the response's body came. */
  got(bytes: number): void {
    this.received += bytes;
    this.timeline.add(bytes);
    this.news.response = true;
    this.showIn(LOOK_MS + this.received * LOOK_MS_PER_BYTE);
  }

  end(last: Pick<NetbridgeEvent, 'phase' | 'error' | 'cancelled'>): void {
    if (this.settled) return;
    this.settled = true;
    this.forget();
    const ts = now();
    this.tell({ ts, durationMs: ts - this.start, ...last }, true);
  }

  /** Show what is new, unless the call is over before that. */
  private showIn(ms: number): void {
    if (this.settled) return;
    this.timer ??= later(() => this.show(), ms);
    this.timer.unref?.();
  }

  private show(): void {
    if (!this.news.request && !this.news.response) return;
    // The time of a call that is still open is the one it started at.
    this.tell({ phase: this.hasStatus && !this.settled ? 'response' : 'start', ts: this.start });
  }

  private tell(event: Pick<NetbridgeEvent, 'phase' | 'ts'> & Fields, whole = false): void {
    cancelLater(this.timer);
    this.timer = undefined;
    const { request, response } = this.news;
    this.news = { request: false, response: false };
    emit({
      ...this.base,
      ...(request && { parentId: this.parentId, stack: this.stack(), ...this.read.request() }),
      ...((response || whole) && { ...this.answered, ...this.read.response(), ...this.timeline.fields() }),
      ...event,
    });
  }
}
