import { useCallback, useEffect, useRef, useState } from 'react';
import type { Entry, MockRule, NetbridgeEvent } from '../../src/protocol';
import { LiveTable } from './liveTable';
import type { CapturedRequest } from './types';

const RETRY_MS = 3000;

/** `lost` when netbridge can't be reached any more: what is shown is what it had sent. */
export type Connection = 'opening' | 'live' | 'lost';

interface RequestsState {
  requests: CapturedRequest[];
  /** Changes when the list was emptied, or another run of netbridge replaced it. */
  run: number;
  connection: Connection;
  clearAll: () => Promise<void>;
  /** How many entries a paused list doesn't show yet; null while it isn't paused. */
  waiting: number | null;
  setPaused: (on: boolean) => void;
  /** Shows an entry in a paused list, too. */
  ask: (id: string) => void;
  /** The same for the replay of an entry that is sent again now. */
  askReplayOf: (id: string) => void;
  /** The collector's mock rules, kept current over the same stream. */
  mocks: MockRule[];
  /** Clients that the app makes calls with, but whose calls netbridge can't see. */
  unseen: string[];
}

/** Connects to the collector's SSE stream and maintains the request table. */
export function useRequests(bufferLimit?: number): RequestsState {
  const tableRef = useRef<LiveTable | null>(null);
  tableRef.current ??= new LiveTable(bufferLimit);
  const table = tableRef.current;
  const frameRef = useRef<number | null>(null);
  const [connection, setConnection] = useState<Connection>('opening');
  const [requests, setRequests] = useState<CapturedRequest[]>([]);
  const [run, setRun] = useState(table.run);
  const [waiting, setWaiting] = useState<number | null>(null);
  const [mocks, setMocks] = useState<MockRule[]>([]);
  const [unseen, setUnseen] = useState<string[]>([]);

  // Coalesce bursts of SSE events into a single render per animation frame.
  // The table stays authoritative, so no events are dropped — only the
  // redundant setState that a per-event publish would run on every message.
  const schedulePublish = useCallback(() => {
    if (frameRef.current != null) return;
    frameRef.current = requestAnimationFrame(() => {
      frameRef.current = null;
      setRequests(table.rows());
      setRun(table.run);
      setWaiting(table.waiting());
    });
  }, [table]);

  useEffect(() => {
    let es: EventSource;
    let retry: ReturnType<typeof setTimeout> | undefined;

    const connect = () => {
      es = new EventSource('/events');
      es.onopen = () => {
        setConnection('live');
        table.opened();
      };
      es.onerror = () => {
        setConnection('lost');
        // The browser reconnects on its own, except after an answer that isn't a stream.
        if (es.readyState === EventSource.CLOSED) retry = setTimeout(connect, RETRY_MS);
      };
      // These two are sent when the stream opens, and on every change.
      es.addEventListener('mocks', (ev) => setMocks(JSON.parse((ev as MessageEvent).data)));
      es.addEventListener('unseen', (ev) => setUnseen(JSON.parse((ev as MessageEvent).data)));
      es.addEventListener('snapshot', (ev) => {
        table.snapshot(JSON.parse((ev as MessageEvent).data) as Entry[]);
        schedulePublish();
      });
      es.addEventListener('clear', () => {
        table.clear();
        schedulePublish();
      });
      es.onmessage = (ev) => {
        table.event(JSON.parse(ev.data) as NetbridgeEvent);
        schedulePublish();
      };
    };

    connect();
    return () => {
      clearTimeout(retry);
      es.close();
      if (frameRef.current != null) {
        cancelAnimationFrame(frameRef.current);
        frameRef.current = null;
      }
    };
  }, [table, schedulePublish]);

  const clearAll = useCallback(async () => {
    try {
      // The stream's `clear` event empties the table, in order with the calls around it.
      if ((await fetch('/api/clear', { method: 'POST' })).ok) return;
    } catch {
      /* netbridge is gone; the rows are only here now */
    }
    table.clear();
    schedulePublish();
  }, [table, schedulePublish]);

  const setPaused = useCallback(
    (on: boolean) => {
      if (on) table.pause();
      else table.resume();
      schedulePublish();
    },
    [table, schedulePublish]
  );
  const ask = useCallback(
    (id: string) => {
      table.ask(id);
      schedulePublish();
    },
    [table, schedulePublish]
  );
  const askReplayOf = useCallback((id: string) => table.askReplayOf(id), [table]);

  return { requests, run, connection, clearAll, waiting, setPaused, ask, askReplayOf, mocks, unseen };
}
