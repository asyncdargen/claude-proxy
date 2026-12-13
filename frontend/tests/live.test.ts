import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LiveClient, withQuery } from '../src/live';

class MockSocket {
  static instances: MockSocket[] = [];
  readyState = 0;
  sent: Array<Record<string, unknown>> = [];
  onopen: (() => void) | null = null;
  onmessage: ((ev: { data: string }) => void) | null = null;
  onclose: ((ev: { code: number }) => void) | null = null;
  onerror: (() => void) | null = null;
  constructor(public url: string) { MockSocket.instances.push(this); }
  send(text: string) { this.sent.push(JSON.parse(text)); }
  close() { this.readyState = 3; }
  // test drivers
  accept() { this.readyState = 1; this.onopen?.(); }
  push(msg: unknown) { this.onmessage?.({ data: JSON.stringify(msg) }); }
  drop(code = 1006) { this.readyState = 3; this.onclose?.({ code }); }
  ops(op: string) { return this.sent.filter((m) => m.op === op); }
}

function fakeDoc() {
  const listeners: Array<() => void> = [];
  return {
    visibilityState: 'visible' as DocumentVisibilityState,
    addEventListener: (_: string, fn: () => void) => { listeners.push(fn); },
    removeEventListener: () => {},
    set(v: DocumentVisibilityState) { this.visibilityState = v; listeners.forEach((fn) => fn()); },
  };
}

const last = () => MockSocket.instances[MockSocket.instances.length - 1];

describe('LiveClient', () => {
  let doc: ReturnType<typeof fakeDoc>;
  let httpGet: ReturnType<typeof vi.fn>;
  let client: LiveClient;

  beforeEach(() => {
    vi.useFakeTimers();
    MockSocket.instances = [];
    doc = fakeDoc();
    httpGet = vi.fn(async (path: string) => ({ via: 'http', path }));
    client = new LiveClient({
      url: () => 'ws://test/api/ws',
      WebSocketImpl: MockSocket as unknown as new (url: string) => WebSocket,
      connectTimeoutMs: 1_000,
      getTimeoutMs: 2_000,
      backoff: (n) => 100 * (n + 1),
      httpGet,
      doc: doc as unknown as Document,
    });
  });

  afterEach(() => {
    client.close();
    vi.useRealTimers();
  });

  it('subscribes once the socket opens and delivers snapshots', () => {
    const onData = vi.fn();
    const poll = vi.fn(async () => 'polled');
    client.subscribe('pool', { onData, onError: vi.fn(), poll, pollMs: 5_000 });
    expect(MockSocket.instances).toHaveLength(1);
    last().accept();
    expect(last().ops('sub')).toEqual([{ op: 'sub', topic: 'pool' }]);
    last().push({ op: 'snap', topic: 'pool', data: { n: 1 } });
    expect(onData).toHaveBeenCalledWith({ n: 1 });
    expect(poll).not.toHaveBeenCalled();
  });

  it('reconnects with backoff and resubscribes every topic', () => {
    client.subscribe('pool', { onData: vi.fn(), onError: vi.fn(), poll: async () => null, pollMs: 5_000 });
    const handler = vi.fn();
    client.onEvent('usage', handler);
    last().accept();
    const first = last();
    first.drop();
    expect(MockSocket.instances).toHaveLength(1);
    vi.advanceTimersByTime(100);
    expect(MockSocket.instances).toHaveLength(2);
    last().accept();
    expect(last().ops('sub').map((m) => m.topic).sort()).toEqual(['pool', 'usage']);
    // event subscribers are told they may have missed something
    expect(handler).toHaveBeenCalledWith(null);
    // an opened socket resets the backoff; consecutive failures then wait longer each time
    last().drop();
    vi.advanceTimersByTime(100);
    expect(MockSocket.instances).toHaveLength(3);
    last().drop();
    vi.advanceTimersByTime(100);
    expect(MockSocket.instances).toHaveLength(3);
    vi.advanceTimersByTime(100);
    expect(MockSocket.instances).toHaveLength(4);
  });

  it('polls over HTTP while the socket is down and stops once it opens', async () => {
    const onData = vi.fn();
    const poll = vi.fn(async () => ({ via: 'poll' }));
    client.subscribe('sessions', { onData, onError: vi.fn(), poll, pollMs: 1_000 });
    last().drop(); // handshake refused (e.g. a proxy that does not upgrade)
    await vi.advanceTimersByTimeAsync(0);
    expect(poll).toHaveBeenCalledTimes(1);
    expect(onData).toHaveBeenCalledWith({ via: 'poll' });
    // reconnect attempts keep failing: polling continues on its own interval
    await vi.advanceTimersByTimeAsync(100);
    last().drop();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(poll).toHaveBeenCalledTimes(2);
    // the socket finally opens: subscription takes over, polling stops
    await vi.advanceTimersByTimeAsync(200);
    last().accept();
    expect(last().ops('sub')).toEqual([{ op: 'sub', topic: 'sessions' }]);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(poll).toHaveBeenCalledTimes(2);
  });

  it('starts polling when the first connect hangs', async () => {
    const poll = vi.fn(async () => 1);
    client.subscribe('pool', { onData: vi.fn(), onError: vi.fn(), poll, pollMs: 10_000 });
    await vi.advanceTimersByTimeAsync(999);
    expect(poll).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(poll).toHaveBeenCalledTimes(1);
  });

  it('falls back to polling a topic the server refuses', async () => {
    const onError = vi.fn();
    const poll = vi.fn(async () => { throw new Error('Missing permission ACCOUNTS_VIEW'); });
    client.subscribe('pool', { onData: vi.fn(), onError, poll, pollMs: 1_000 });
    last().accept();
    last().push({ op: 'error', topic: 'pool', status: 403, message: 'Missing permission ACCOUNTS_VIEW' });
    await vi.advanceTimersByTimeAsync(0);
    expect(onError).toHaveBeenCalledWith('Missing permission ACCOUNTS_VIEW');
    expect(poll).toHaveBeenCalledTimes(1);
  });

  it('pauses while hidden and resyncs when visible again', async () => {
    client.subscribe('pool', { onData: vi.fn(), onError: vi.fn(), poll: async () => null, pollMs: 1_000 });
    last().accept();
    doc.set('hidden');
    expect(last().ops('unsub')).toEqual([{ op: 'unsub', topic: 'pool' }]);
    doc.set('visible');
    expect(last().ops('sub')).toHaveLength(2);
  });

  it('does not poll while hidden', async () => {
    const poll = vi.fn(async () => null);
    doc.set('hidden');
    client.subscribe('pool', { onData: vi.fn(), onError: vi.fn(), poll, pollMs: 1_000 });
    last().drop();
    await vi.advanceTimersByTimeAsync(3_000);
    expect(poll).not.toHaveBeenCalled();
    doc.set('visible');
    await vi.advanceTimersByTimeAsync(0);
    expect(poll).toHaveBeenCalledTimes(1);
  });

  it('get goes over the socket when open and over HTTP otherwise', async () => {
    await expect(client.get('/api/config')).resolves.toEqual({ via: 'http', path: '/api/config' });
    client.onEvent('usage', vi.fn());
    last().accept();
    const p = client.get('/api/stats/mine', { tz: 'UTC', ids: [1, 2], skip: undefined });
    const req = last().ops('get')[0];
    expect(req).toMatchObject({ path: '/api/stats/mine', query: { tz: 'UTC', ids: ['1', '2'] } });
    last().push({ op: 'res', id: req.id, status: 200, body: { ok: true } });
    await expect(p).resolves.toEqual({ ok: true });

    const denied = client.get('/api/users');
    last().push({ op: 'res', id: last().ops('get')[1].id, status: 403, body: { message: 'Missing permission USERS_MANAGE' } });
    await expect(denied).rejects.toThrow('Missing permission USERS_MANAGE');
  });

  it('re-sends a get over HTTP when the socket dies or stays silent', async () => {
    client.onEvent('usage', vi.fn());
    last().accept();
    const dying = client.get('/api/a');
    last().drop();
    await expect(dying).resolves.toEqual({ via: 'http', path: '/api/a' });

    await vi.advanceTimersByTimeAsync(100);
    last().accept();
    const silent = client.get('/api/b', { x: 1 });
    await vi.advanceTimersByTimeAsync(2_000);
    await expect(silent).resolves.toEqual({ via: 'http', path: '/api/b?x=1' });
  });

  it('stays idle without subscribers', () => {
    const off = client.subscribe('pool', { onData: vi.fn(), onError: vi.fn(), poll: async () => null, pollMs: 1_000 });
    last().accept();
    off();
    expect(last().ops('unsub')).toEqual([{ op: 'unsub', topic: 'pool' }]);
    last().drop();
    vi.advanceTimersByTime(10_000);
    expect(MockSocket.instances).toHaveLength(1);
  });
});

describe('withQuery', () => {
  it('encodes values and repeats arrays', () => {
    expect(withQuery('/api/x', { a: 'b c', n: 2, list: [1, 2], none: null })).toBe('/api/x?a=b+c&n=2&list=1&list=2');
    expect(withQuery('/api/x')).toBe('/api/x');
  });
});
