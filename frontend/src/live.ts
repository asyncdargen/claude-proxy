// Live admin-panel updates over one WebSocket per tab (/api/ws), with HTTP polling as the
// fallback whenever the socket is down — behind a proxy that refuses upgrades nothing breaks,
// it just polls the way the panel always did.
//
// Protocol (see service live/LiveConnection.kt):
//   → {op:'sub'|'unsub', topic}            ← {op:'snap', topic, data}   snapshot topics
//                                          ← {op:'event', topic, data}  event topics
//   → {op:'get', id, path, query?}         ← {op:'res', id, status, body}
//                                          ← {op:'error', topic?, status, message}
import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { currentSessionGeneration, httpGet, registerSocketGet, reportSessionStatus } from './api';

/** Snapshot topics: the server pushes the whole payload, once on subscribe and on every change. */
export type SnapshotTopic = 'pool' | 'my-accounts' | 'sessions';
/** Event topics: "something changed" notices; refetch what the page shows. */
export type EventTopic = 'usage' | 'limits';

export interface SessionCounts { proxy: number; routing: number }
/** Payload of the `sessions` topic (GET /api/live/sessions); `global` only for pool viewers. */
export interface LiveSessions { own: SessionCounts; global: SessionCounts | null }
export interface UsageEvent { source: 'proxy' | 'routing' | 'chat' | string; userId: number | null }
export interface LimitEvent { accountId: number }

export type Query = Record<string, string | number | boolean | null | undefined | Array<string | number>>;
export type LiveState = 'idle' | 'connecting' | 'open' | 'down';

interface TopicSink {
  onData: (data: unknown) => void;
  onError: (message: string) => void;
  poll: () => Promise<unknown>;
  pollMs: number;
  timer?: ReturnType<typeof setTimeout>;
  polling: boolean;
}

interface EventSink {
  handler: (data: unknown | null) => void;
  fallbackMs: number;
  timer?: ReturnType<typeof setInterval>;
}

interface Pending {
  resolve: (v: unknown) => void;
  reject: (e: unknown) => void;
  fallback: () => void;
  timer: ReturnType<typeof setTimeout>;
}

type WebSocketCtor = new (url: string) => WebSocket;

export interface LiveOptions {
  url?: () => string;
  WebSocketImpl?: WebSocketCtor;
  /** Socket still not open after this long → poll meanwhile (it keeps trying). */
  connectTimeoutMs?: number;
  /** A `get` unanswered after this long is re-sent over HTTP. */
  getTimeoutMs?: number;
  /** Delay before reconnect attempt `n` (0-based). */
  backoff?: (attempt: number) => number;
  httpGet?: (path: string) => Promise<unknown>;
  doc?: Pick<Document, 'visibilityState' | 'addEventListener' | 'removeEventListener'>;
}

const OPEN = 1; // WebSocket.OPEN, spelled out so test doubles need not define it
const SESSION_ENDED = 4401;

function defaultUrl(): string {
  const proto = window.location.protocol === 'https:' ? 'wss' : 'ws';
  return `${proto}://${window.location.host}/api/ws`;
}

function defaultBackoff(attempt: number): number {
  const base = Math.min(30_000, 1_000 * 2 ** attempt);
  return base / 2 + Math.random() * (base / 2);
}

export function withQuery(path: string, query?: Query): string {
  if (!query) return path;
  const p = new URLSearchParams();
  for (const [k, v] of Object.entries(query)) {
    if (v == null) continue;
    if (Array.isArray(v)) v.forEach((x) => p.append(k, String(x)));
    else p.append(k, String(v));
  }
  const qs = p.toString();
  return qs ? `${path}?${qs}` : path;
}

function cleanQuery(query?: Query): Record<string, string | string[]> | undefined {
  if (!query) return undefined;
  const out: Record<string, string | string[]> = {};
  for (const [k, v] of Object.entries(query)) {
    if (v == null) continue;
    out[k] = Array.isArray(v) ? v.map(String) : String(v);
  }
  return out;
}

export class LiveClient {
  private current: LiveState = 'idle';
  private readonly stateListeners = new Set<(state: LiveState) => void>();
  private ws: WebSocket | null = null;
  private readonly topics = new Map<string, Set<TopicSink>>();
  private readonly events = new Map<string, Set<EventSink>>();
  private readonly snapshots = new Map<string, unknown>();
  private readonly refused = new Set<string>();
  private readonly pending = new Map<string, Pending>();
  private nextId = 1;
  private attempt = 0;
  private reconnectTimer?: ReturnType<typeof setTimeout>;
  private connectTimer?: ReturnType<typeof setTimeout>;
  private readonly opts: Required<Omit<LiveOptions, 'doc'>> & { doc: LiveOptions['doc'] };
  private readonly onVisibility = () => this.visibilityChanged();

  constructor(options: LiveOptions = {}) {
    this.opts = {
      url: options.url ?? defaultUrl,
      WebSocketImpl: options.WebSocketImpl ?? (typeof WebSocket !== 'undefined' ? WebSocket : (undefined as unknown as WebSocketCtor)),
      connectTimeoutMs: options.connectTimeoutMs ?? 3_000,
      getTimeoutMs: options.getTimeoutMs ?? 10_000,
      backoff: options.backoff ?? defaultBackoff,
      httpGet: options.httpGet ?? ((path) => httpGet(path)),
      doc: options.doc ?? (typeof document !== 'undefined' ? document : undefined),
    };
    this.opts.doc?.addEventListener('visibilitychange', this.onVisibility);
  }

  private get visible(): boolean {
    return this.opts.doc?.visibilityState !== 'hidden';
  }

  private get open(): boolean {
    return this.state === 'open' && this.ws?.readyState === OPEN;
  }

  get state(): LiveState {
    return this.current;
  }

  private set state(next: LiveState) {
    if (next === this.current) return;
    this.current = next;
    this.stateListeners.forEach((fn) => fn(next));
  }

  /** The socket is up and answering: `get` goes over it. */
  get connected(): boolean {
    return this.open;
  }

  /** Follow connection state changes (the sidebar's Live/Polling indicator). */
  onState(listener: (state: LiveState) => void): () => void {
    this.stateListeners.add(listener);
    return () => { this.stateListeners.delete(listener); };
  }

  private get wanted(): boolean {
    return this.topics.size > 0 || this.events.size > 0;
  }

  // ---- public API ----

  /** Follow a snapshot topic. Polls [sink.poll] whenever the socket can't deliver it. */
  subscribe(topic: string, sink: Omit<TopicSink, 'polling' | 'timer'>): () => void {
    const entry: TopicSink = { ...sink, polling: false };
    let set = this.topics.get(topic);
    const first = !set;
    if (!set) { set = new Set(); this.topics.set(topic, set); }
    set.add(entry);
    if (this.snapshots.has(topic)) entry.onData(this.snapshots.get(topic));
    if (first && this.open && this.visible) this.send({ op: 'sub', topic });
    this.ensureConnected();
    this.updatePolling(entry, topic);
    return () => {
      this.stopPolling(entry);
      set!.delete(entry);
      if (set!.size === 0) {
        this.topics.delete(topic);
        this.snapshots.delete(topic);
        this.refused.delete(topic);
        if (this.open) this.send({ op: 'unsub', topic });
      }
    };
  }

  /**
   * Follow an event topic. [handler] gets each event's data, or `null` meaning "events may have
   * been missed, refetch" — after a reconnect, when the tab becomes visible again, and every
   * [fallbackMs] while the socket is down.
   */
  onEvent(topic: string, handler: (data: unknown | null) => void, fallbackMs = 10_000): () => void {
    const entry: EventSink = { handler, fallbackMs };
    let set = this.events.get(topic);
    const first = !set;
    if (!set) { set = new Set(); this.events.set(topic, set); }
    set.add(entry);
    if (first && this.open && this.visible) this.send({ op: 'sub', topic });
    this.ensureConnected();
    this.updateEventFallback(entry);
    return () => {
      if (entry.timer) clearInterval(entry.timer);
      set!.delete(entry);
      if (set!.size === 0) {
        this.events.delete(topic);
        if (this.open) this.send({ op: 'unsub', topic });
      }
    };
  }

  /** GET an /api/ path: over the socket when it is open, else (or if it doesn't answer) over HTTP. */
  get<T>(path: string, query?: Query): Promise<T> {
    const http = () => this.opts.httpGet(withQuery(path, query)) as Promise<T>;
    if (!this.open) {
      // a request is no reason to keep a socket alive, but it may as well start one
      return http();
    }
    return new Promise<T>((resolve, reject) => {
      const id = String(this.nextId++);
      const generation = currentSessionGeneration();
      const fallback = () => { this.pending.delete(id); http().then(resolve, reject); };
      const timer = setTimeout(fallback, this.opts.getTimeoutMs);
      this.pending.set(id, {
        resolve: resolve as (v: unknown) => void,
        reject,
        fallback,
        timer,
      });
      (this.pending.get(id) as Pending & { generation?: number }).generation = generation;
      this.send({ op: 'get', id, path, query: cleanQuery(query) });
    });
  }

  /** Tear everything down (tests; a page never needs it). */
  close(): void {
    this.topics.forEach((set) => set.forEach((s) => this.stopPolling(s)));
    this.events.forEach((set) => set.forEach((s) => s.timer && clearInterval(s.timer)));
    this.topics.clear();
    this.events.clear();
    clearTimeout(this.reconnectTimer);
    clearTimeout(this.connectTimer);
    this.opts.doc?.removeEventListener('visibilitychange', this.onVisibility);
    const ws = this.ws;
    this.ws = null;
    this.state = 'idle';
    ws?.close();
  }

  // ---- connection ----

  private ensureConnected(): void {
    if (this.ws || this.reconnectTimer || !this.wanted || !this.opts.WebSocketImpl) return;
    this.connect();
  }

  private connect(): void {
    this.reconnectTimer = undefined;
    if (!this.wanted) { this.state = 'idle'; return; }
    let ws: WebSocket;
    try {
      ws = new this.opts.WebSocketImpl(this.opts.url());
    } catch {
      this.failed();
      return;
    }
    this.ws = ws;
    // The first attempt gets a moment before the hooks start polling; a retry keeps polling.
    if (this.state === 'idle') this.state = 'connecting';
    clearTimeout(this.connectTimer);
    this.connectTimer = setTimeout(() => {
      if (this.ws === ws && ws.readyState !== OPEN && this.state === 'connecting') {
        this.state = 'down';
        this.refreshAllFallbacks();
      }
    }, this.opts.connectTimeoutMs);
    ws.onopen = () => {
      if (this.ws !== ws) return;
      clearTimeout(this.connectTimer);
      this.attempt = 0;
      this.state = 'open';
      this.refused.clear();
      if (this.visible) this.subscribeAll();
      this.refreshAllFallbacks();
    };
    ws.onmessage = (ev: MessageEvent) => {
      if (this.ws === ws) this.receive(String(ev.data));
    };
    ws.onclose = (ev: CloseEvent) => {
      if (this.ws !== ws) return;
      this.ws = null;
      clearTimeout(this.connectTimer);
      // A session that ended needs no retry storm: the fallback polls get the 401 and the app
      // drops to the login screen, which unsubscribes everything.
      if (ev?.code === SESSION_ENDED) this.attempt = Math.max(this.attempt, 3);
      this.failed();
    };
    ws.onerror = () => { /* onclose follows */ };
  }

  private failed(): void {
    const wasOpen = this.state === 'open';
    this.state = this.wanted ? 'down' : 'idle';
    this.pending.forEach((p) => { clearTimeout(p.timer); p.fallback(); });
    this.pending.clear();
    if (wasOpen || this.state === 'down') this.refreshAllFallbacks();
    if (!this.wanted) return;
    const delay = this.opts.backoff(this.attempt++);
    this.reconnectTimer = setTimeout(() => this.connect(), delay);
  }

  private send(msg: unknown): void {
    if (this.ws?.readyState === OPEN) this.ws.send(JSON.stringify(msg));
  }

  private subscribeAll(): void {
    this.topics.forEach((_, topic) => this.send({ op: 'sub', topic }));
    this.events.forEach((set, topic) => {
      this.send({ op: 'sub', topic });
      set.forEach((s) => s.handler(null)); // resync: whatever happened while we were away
    });
  }

  private visibilityChanged(): void {
    if (this.open) {
      if (this.visible) this.subscribeAll();
      else {
        this.topics.forEach((_, topic) => this.send({ op: 'unsub', topic }));
        this.events.forEach((_, topic) => this.send({ op: 'unsub', topic }));
      }
    } else if (this.visible) {
      this.events.forEach((set) => set.forEach((s) => s.handler(null)));
    }
    this.refreshAllFallbacks();
  }

  private receive(text: string): void {
    let msg: { op?: string; topic?: string; id?: string | number; status?: number; body?: unknown; data?: unknown; message?: string };
    try { msg = JSON.parse(text); } catch { return; }
    switch (msg.op) {
      case 'snap': {
        if (!msg.topic || !this.topics.has(msg.topic)) return;
        this.snapshots.set(msg.topic, msg.data);
        this.topics.get(msg.topic)!.forEach((s) => s.onData(msg.data));
        return;
      }
      case 'event': {
        if (!msg.topic) return;
        this.events.get(msg.topic)?.forEach((s) => s.handler(msg.data ?? null));
        return;
      }
      case 'res': {
        const id = String(msg.id);
        const p = this.pending.get(id) as (Pending & { generation?: number }) | undefined;
        if (!p) return;
        this.pending.delete(id);
        clearTimeout(p.timer);
        const status = msg.status ?? 0;
        const body = msg.body as { message?: string } | null | undefined;
        if (status === 406) { p.fallback(); return; } // binary answer: HTTP only
        reportSessionStatus(p.generation ?? currentSessionGeneration(), status, body?.message);
        if (status >= 200 && status < 300) p.resolve(msg.body);
        else p.reject(new Error(body?.message || `HTTP ${status}`));
        return;
      }
      case 'error': {
        if (!msg.topic) return;
        // Refused (e.g. 403): poll it over HTTP instead, so the page shows the same error it
        // always did and recovers the same way.
        this.refused.add(msg.topic);
        this.snapshots.delete(msg.topic);
        this.topics.get(msg.topic)?.forEach((s) => {
          s.onError(msg.message || `HTTP ${msg.status}`);
          this.updatePolling(s, msg.topic!);
        });
        return;
      }
      default:
        return;
    }
  }

  // ---- fallback polling ----

  private refreshAllFallbacks(): void {
    this.topics.forEach((set, topic) => set.forEach((s) => this.updatePolling(s, topic)));
    this.events.forEach((set) => set.forEach((s) => this.updateEventFallback(s)));
  }

  private shouldPoll(topic: string): boolean {
    if (!this.visible) return false;
    if (this.refused.has(topic)) return true;
    return this.state === 'down' || this.state === 'idle';
  }

  private updatePolling(sink: TopicSink, topic: string): void {
    if (this.shouldPoll(topic)) {
      if (!sink.polling) {
        sink.polling = true;
        void this.pollOnce(sink, topic);
      }
    } else {
      this.stopPolling(sink);
    }
  }

  private stopPolling(sink: TopicSink): void {
    sink.polling = false;
    if (sink.timer) clearTimeout(sink.timer);
    sink.timer = undefined;
  }

  private async pollOnce(sink: TopicSink, topic: string): Promise<void> {
    try {
      const data = await sink.poll();
      if (sink.polling) sink.onData(data);
    } catch (e) {
      if (sink.polling) sink.onError(e instanceof Error ? e.message : String(e));
    }
    if (!sink.polling) return;
    sink.timer = setTimeout(() => {
      if (sink.polling && this.shouldPoll(topic)) void this.pollOnce(sink, topic);
      else this.stopPolling(sink);
    }, sink.pollMs);
  }

  private updateEventFallback(sink: EventSink): void {
    const poll = this.visible && (this.state === 'down' || this.state === 'idle');
    if (poll && !sink.timer) {
      sink.timer = setInterval(() => sink.handler(null), sink.fallbackMs);
    } else if (!poll && sink.timer) {
      clearInterval(sink.timer);
      sink.timer = undefined;
    }
  }
}

/** The tab's one socket. It connects on first use, not at import. */
export const live = new LiveClient();

/** GET over the socket when it is open, else over HTTP. Same result and errors as `api`. */
export function liveGet<T>(path: string, query?: Query): Promise<T> {
  return live.get<T>(path, query);
}

export interface LiveTopic<T> {
  data: T | undefined;
  error: string | null;
}

/**
 * Live data for a snapshot topic. While the socket is down (or refuses the topic), it calls
 * [fallbackFetch] every [fallbackMs] instead — which is why it must be the HTTP call the page
 * used to poll; both deliver the same payload.
 */
export function useLiveTopic<T>(topic: SnapshotTopic, fallbackFetch: () => Promise<T>, fallbackMs = 10_000, enabled = true): LiveTopic<T> {
  const [state, setState] = useState<LiveTopic<T>>({ data: undefined, error: null });
  const fetchRef = useRef(fallbackFetch);
  fetchRef.current = fallbackFetch;
  useEffect(() => {
    if (!enabled) return;
    return live.subscribe(topic, {
      onData: (data) => setState({ data: data as T, error: null }),
      onError: (error) => setState((s) => ({ data: s.data, error })),
      poll: () => fetchRef.current(),
      pollMs: fallbackMs,
    });
  }, [topic, fallbackMs, enabled]);
  return state;
}

/**
 * Run [handler] on each event of [topic], and with `null` whenever events may have been missed
 * (reconnect, tab visible again, every [fallbackMs] while the socket is down). Typical use:
 * refetch the page's data either way.
 */
export function useLiveEvent<T = unknown>(topic: EventTopic, handler: (data: T | null) => void, fallbackMs = 10_000): void {
  const ref = useRef(handler);
  ref.current = handler;
  useEffect(() => live.onEvent(topic, (d) => ref.current(d as T | null), fallbackMs), [topic, fallbackMs]);
}

export interface LiveRefetchOptions<T> {
  enabled?: boolean;
  /** Refetch this often while the socket is down (the page's old polling interval). */
  fallbackMs?: number;
  /** A burst of events (one per upstream response under load) becomes one refetch this much later. */
  delayMs?: number;
  /** Event-driven refetches at most this often — for pages whose reload is a handful of queries. */
  minGapMs?: number;
  /** Ignore events that can't change what the page shows. */
  filter?: (event: T) => boolean;
}

/**
 * A resync right after a fetch is wasted: the socket opening a moment after the page's own first
 * load, or two event topics' fallback timers firing together.
 */
const RESYNC_GRACE_MS = 1_500;

/**
 * Re-run [fn] when [topics] report a change: events are coalesced (not reset — under steady
 * traffic a resetting debounce would never fire) into one call [delayMs] later, at most one per
 * [minGapMs]. "Maybe missed something" (reconnect, tab visible again, the fallback tick while the
 * socket is down) refetches at once. The page still does its own initial load.
 */
/**
 * Stats follow the socket near-instantly: a burst of events (several upstream responses landing
 * together) is folded into one refetch this soon after the first…
 */
export const LIVE_DELAY_MS = 150;
/** …and a page refetches at most this often, so steady traffic can't turn into a query storm. */
export const LIVE_MIN_GAP_MS = 1_000;

export function useLiveRefetch<T = unknown>(topics: EventTopic | EventTopic[], fn: () => void, options: LiveRefetchOptions<T> = {}): void {
  const { enabled = true, fallbackMs = 10_000, delayMs = LIVE_DELAY_MS, filter } = options;
  const minGapMs = options.minGapMs ?? LIVE_MIN_GAP_MS;
  const fnRef = useRef(fn);
  fnRef.current = fn;
  const filterRef = useRef(filter);
  filterRef.current = filter;
  const list = Array.isArray(topics) ? topics : [topics];
  const key = list.join(',');
  useEffect(() => {
    if (!enabled) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let last = Date.now(); // the page loads on mount
    const run = () => { timer = undefined; last = Date.now(); fnRef.current(); };
    const handler = (data: unknown | null) => {
      if (data == null) {
        clearTimeout(timer);
        timer = undefined;
        if (Date.now() - last >= RESYNC_GRACE_MS) run();
        return;
      }
      if (filterRef.current && !filterRef.current(data as T)) return;
      if (timer) return;
      timer = setTimeout(run, Math.max(delayMs, last + minGapMs - Date.now()));
    };
    const offs = key.split(',').map((t) => live.onEvent(t, handler, fallbackMs));
    return () => { offs.forEach((off) => off()); clearTimeout(timer); };
  }, [key, enabled, fallbackMs, delayMs, minGapMs]);
}

/** The shared socket's connection state, for the Live/Polling indicator. */
export function useLiveState(): LiveState {
  return useSyncExternalStore((cb) => live.onState(cb), () => live.state);
}

// ---- plain GETs from api.ts over the socket ----

const SEGMENT = /^[A-Za-z0-9._~%:@!$&'()*+,;=-]+$/;

/** Client-side copy of the server's `allowedPath`: anything else would come back as a 400. */
export function socketPath(path: string): boolean {
  if (!path.startsWith('/api/') || path.length > 512) return false;
  if (path === '/api/ws' || (path.startsWith('/api/auth/') && path !== '/api/auth/me')) return false;
  return path.slice(1).split('/').every((seg) => {
    if (!seg || !SEGMENT.test(seg)) return false;
    let decoded: string;
    try { decoded = decodeURIComponent(seg); } catch { return false; }
    return decoded !== '.' && decoded !== '..' && !decoded.includes('/') && !decoded.includes('\\');
  });
}

/** "/api/x?a=1&b=2&b=3" → ["/api/x", {a: "1", b: ["2", "3"]}] — the socket takes the query apart. */
export function splitQuery(url: string): [string, Query | undefined] {
  const i = url.indexOf('?');
  if (i < 0) return [url, undefined];
  const query: Record<string, string | string[]> = {};
  new URLSearchParams(url.slice(i + 1)).forEach((v, k) => {
    const prev = query[k];
    query[k] = prev === undefined ? v : Array.isArray(prev) ? [...prev, v] : [prev, v];
  });
  return [url.slice(0, i), query];
}

/** Route api.ts's plain GETs through [client] while it is connected. */
export function socketGetVia(client: LiveClient) {
  return (url: string): Promise<unknown> | null => {
    if (!client.connected) return null;
    const [path, query] = splitQuery(url);
    if (!socketPath(path)) return null;
    return client.get(path, query);
  };
}

registerSocketGet(socketGetVia(live));
