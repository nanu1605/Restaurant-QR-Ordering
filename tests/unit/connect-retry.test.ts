import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';

import { beforeEach, describe, expect, it, vi } from 'vitest';

import { sendEmail } from '@/lib/email/resend';
import {
  CONNECT_ATTEMPTS,
  isConnectTimeout,
  isDroppedConnection,
  retryingConnect,
} from '@/lib/http/connect-retry';
import { createAdminClient } from '@/lib/supabase/admin';
import { verifyTurnstile } from '@/lib/turnstile';
import { chatCompletion } from '@/lib/vision/openai-compatible';

// A request whose connection never opened goes again (docs/DECISIONS.md VPS-169), and one whose
// connection dropped before the answer goes again once when sending it twice does no harm
// (VPS-170); nothing else does.

// The admin client's database, for the health check's read below.
vi.mock('@/lib/env', () => ({
  getPublicEnv: () => ({ NEXT_PUBLIC_SUPABASE_URL: 'https://db.example.test' }),
}));
vi.mock('@/lib/env.server', () => ({
  getServerEnv: () => ({ SUPABASE_SECRET_KEY: 'sb_secret_test' }),
}));

/** What Node's fetch throws when a handshake doesn't finish in 10 s. */
function connectTimeout() {
  const cause = Object.assign(
    new Error('Connect Timeout Error (attempted address: 203.0.113.9:443, timeout: 10000ms)'),
    { code: 'UND_ERR_CONNECT_TIMEOUT' },
  );
  return new TypeError('fetch failed', { cause });
}

/** What it throws when the other side closes after the request went out. */
function socketClosed() {
  const cause = Object.assign(new Error('other side closed'), { code: 'UND_ERR_SOCKET' });
  return new TypeError('fetch failed', { cause });
}

/** What it throws when the other side resets the connection. */
function connectionReset() {
  const cause = Object.assign(new Error('read ECONNRESET'), {
    code: 'ECONNRESET',
    syscall: 'read',
  });
  return new TypeError('fetch failed', { cause });
}

/** A fetch that throws each given error in turn, then answers `final`. */
function failingThen(errors: Error[], final = () => new Response('{}')) {
  let call = 0;
  return vi.fn<typeof fetch>(async () => {
    const error = errors[call];
    call += 1;
    if (error) throw error;
    return final();
  });
}

/** The warnings logged so far, in order. */
const warnings = () => vi.mocked(console.warn).mock.calls.map(([line]) => line);

beforeEach(() => {
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
});

describe('isConnectTimeout', () => {
  it('finds the code on the error or down its causes, and nothing else', () => {
    expect(isConnectTimeout(connectTimeout())).toBe(true);
    expect(isConnectTimeout({ code: 'UND_ERR_CONNECT_TIMEOUT' })).toBe(true);
    expect(isConnectTimeout(socketClosed())).toBe(false);
    expect(isConnectTimeout(new TypeError('fetch failed'))).toBe(false);
    expect(isConnectTimeout(new DOMException('aborted', 'AbortError'))).toBe(false);
    expect(isConnectTimeout(null)).toBe(false);
    expect(isConnectTimeout('UND_ERR_CONNECT_TIMEOUT')).toBe(false);
  });
});

describe('isDroppedConnection', () => {
  it('finds a closed or reset connection on the error or down its causes, and nothing else', () => {
    expect(isDroppedConnection(socketClosed())).toBe(true);
    expect(isDroppedConnection(connectionReset())).toBe(true);
    expect(isDroppedConnection({ code: 'ECONNRESET' })).toBe(true);
    expect(isDroppedConnection(connectTimeout())).toBe(false);
    expect(isDroppedConnection(new TypeError('fetch failed'))).toBe(false);
    expect(isDroppedConnection(new DOMException('aborted', 'AbortError'))).toBe(false);
    expect(isDroppedConnection(null)).toBe(false);
    expect(isDroppedConnection('UND_ERR_SOCKET')).toBe(false);
  });
});

describe('retryingConnect', () => {
  it('sends once when the first try answers', async () => {
    const fetchImpl = failingThen([]);
    const response = await retryingConnect(fetchImpl)('https://api.example.test/x', {
      method: 'POST',
      body: '{"a":1}',
    });
    expect(response.status).toBe(200);
    expect(fetchImpl).toHaveBeenCalledOnce();
  });

  it('sends again, with the same request, while the connection never opens', async () => {
    const fetchImpl = failingThen([connectTimeout(), connectTimeout()]);
    const init = { method: 'POST', body: '{"a":1}' };
    const response = await retryingConnect(fetchImpl)('https://api.example.test/x', init);
    expect(response.status).toBe(200);
    expect(fetchImpl).toHaveBeenCalledTimes(3);
    for (const [url, sent] of fetchImpl.mock.calls) {
      expect(url).toBe('https://api.example.test/x');
      expect(sent).toBe(init);
    }
    // The host only: never the path, the query or the body.
    expect(vi.mocked(console.warn).mock.calls.map(([line]) => line)).toEqual([
      '[http] no connection to api.example.test in time; sending again (2 of 3)',
      '[http] no connection to api.example.test in time; sending again (3 of 3)',
    ]);
  });

  it('gives up after its tries, with the last error', async () => {
    const last = connectTimeout();
    const fetchImpl = failingThen([connectTimeout(), connectTimeout(), last]);
    await expect(retryingConnect(fetchImpl)('https://api.example.test/x')).rejects.toBe(last);
    expect(fetchImpl).toHaveBeenCalledTimes(CONNECT_ATTEMPTS);
  });

  it('never sends again after any other failure, which may come once the request went out', async () => {
    const headersTimeout = new TypeError('fetch failed', {
      cause: Object.assign(new Error('Headers Timeout Error'), { code: 'UND_ERR_HEADERS_TIMEOUT' }),
    });
    for (const error of [
      new TypeError('fetch failed'),
      headersTimeout,
      new DOMException('aborted', 'AbortError'),
    ]) {
      const fetchImpl = failingThen([error]);
      await expect(retryingConnect(fetchImpl)('https://api.example.test/x')).rejects.toBe(error);
      expect(fetchImpl).toHaveBeenCalledOnce();
    }
  });

  it('sends once a request whose signal has aborted, or whose body reads once', async () => {
    const aborted = new AbortController();
    aborted.abort();
    const stream = new ReadableStream({
      start: (controller) => {
        controller.enqueue(new TextEncoder().encode('x'));
        controller.close();
      },
    });
    const once: [RequestInfo | URL, RequestInit?][] = [
      ['https://api.example.test/x', { signal: aborted.signal }],
      [
        'https://api.example.test/x',
        { method: 'POST', body: stream, duplex: 'half' } as RequestInit,
      ],
      [new Request('https://api.example.test/x', { method: 'POST', body: 'x' })],
    ];
    for (const [input, init] of once) {
      const fetchImpl = failingThen([connectTimeout()]);
      await expect(retryingConnect(fetchImpl)(input, init)).rejects.toThrow('fetch failed');
      expect(fetchImpl).toHaveBeenCalledOnce();
    }
  });

  it('calls the global fetch when given none', async () => {
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockRejectedValueOnce(connectTimeout())
      .mockResolvedValueOnce(new Response('ok'));
    const response = await retryingConnect()('https://api.example.test/x');
    expect(await response.text()).toBe('ok');
    expect(fetchSpy).toHaveBeenCalledTimes(2);
  });
});

describe('retryingConnect, when the connection drops before the answer', () => {
  it('sends a GET again once, after a closed connection or a reset', async () => {
    for (const error of [socketClosed(), connectionReset()]) {
      vi.mocked(console.warn).mockClear();
      const fetchImpl = failingThen([error]);
      const response = await retryingConnect(fetchImpl)('https://api.example.test/x?q=1');
      expect(response.status).toBe(200);
      expect(fetchImpl).toHaveBeenCalledTimes(2);
      // In words of its own, apart from a stalled connection's; the host only.
      expect(warnings()).toEqual([
        '[http] connection to api.example.test dropped before the answer; sending again (2 of 3)',
      ]);
    }
  });

  it('throws a second drop, though tries are left', async () => {
    const second = connectionReset();
    const fetchImpl = failingThen([socketClosed(), second]);
    await expect(retryingConnect(fetchImpl)('https://api.example.test/x')).rejects.toBe(second);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it('sends a HEAD again', async () => {
    const fetchImpl = failingThen([socketClosed()]);
    const response = await retryingConnect(fetchImpl)('https://api.example.test/x', {
      method: 'HEAD',
    });
    expect(response.status).toBe(200);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it('sends once a write without an Idempotency-Key', async () => {
    const writes: [RequestInfo | URL, RequestInit?][] = [
      ['https://api.example.test/x', { method: 'POST', body: '{"a":1}' }],
      ['https://api.example.test/x', { method: 'DELETE' }],
      ['https://api.example.test/x', { method: 'POST', headers: { 'Idempotency-Key': '' } }],
      [new Request('https://api.example.test/x', { method: 'POST' })],
      // As fetch does, headers in init replace the Request's, key and all.
      [
        new Request('https://api.example.test/x', {
          method: 'PATCH',
          headers: { 'Idempotency-Key': 'k' },
        }),
        { headers: { 'Content-Type': 'application/json' } },
      ],
    ];
    for (const [input, init] of writes) {
      const fetchImpl = failingThen([socketClosed()]);
      await expect(retryingConnect(fetchImpl)(input, init)).rejects.toThrow('fetch failed');
      expect(fetchImpl).toHaveBeenCalledOnce();
    }
    expect(warnings()).toEqual([]);
  });

  it('sends a POST with an Idempotency-Key again once, the key in init or on a Request', async () => {
    const keyed: [RequestInfo | URL, RequestInit?][] = [
      [
        'https://api.example.test/x',
        { method: 'POST', headers: { 'Idempotency-Key': 'k1' }, body: '{"a":1}' },
      ],
      [
        'https://api.example.test/x',
        { method: 'post', headers: new Headers({ 'idempotency-key': 'k2' }), body: '{}' },
      ],
      [
        new Request('https://api.example.test/x', {
          method: 'POST',
          headers: { 'Idempotency-Key': 'k3' },
        }),
      ],
    ];
    for (const [input, init] of keyed) {
      const fetchImpl = failingThen([socketClosed()]);
      const response = await retryingConnect(fetchImpl)(input, init);
      expect(response.status).toBe(200);
      expect(fetchImpl).toHaveBeenCalledTimes(2);
      for (const [sentInput, sentInit] of fetchImpl.mock.calls) {
        expect(sentInput).toBe(input);
        expect(sentInit).toBe(init);
      }

      const twice = failingThen([socketClosed(), socketClosed()]);
      await expect(retryingConnect(twice)(input, init)).rejects.toThrow('fetch failed');
      expect(twice).toHaveBeenCalledTimes(2);
    }
  });

  it('sends once a request whose signal has aborted, or whose body reads once', async () => {
    const aborted = new AbortController();
    aborted.abort();
    const stream = new ReadableStream({
      start: (controller) => {
        controller.enqueue(new TextEncoder().encode('x'));
        controller.close();
      },
    });
    const key = { 'Idempotency-Key': 'k' };
    const once: [RequestInfo | URL, RequestInit?][] = [
      ['https://api.example.test/x', { signal: aborted.signal }],
      [
        'https://api.example.test/x',
        { method: 'POST', headers: key, body: stream, duplex: 'half' } as RequestInit,
      ],
      [new Request('https://api.example.test/x', { method: 'POST', headers: key, body: 'x' })],
    ];
    for (const [input, init] of once) {
      const fetchImpl = failingThen([socketClosed()]);
      await expect(retryingConnect(fetchImpl)(input, init)).rejects.toThrow('fetch failed');
      expect(fetchImpl).toHaveBeenCalledOnce();
    }
  });

  it('stays within its tries alongside stalled connections', async () => {
    const fetchImpl = failingThen([connectTimeout(), socketClosed()]);
    const response = await retryingConnect(fetchImpl)('https://api.example.test/x');
    expect(response.status).toBe(200);
    expect(fetchImpl).toHaveBeenCalledTimes(CONNECT_ATTEMPTS);
    expect(warnings()).toEqual([
      '[http] no connection to api.example.test in time; sending again (2 of 3)',
      '[http] connection to api.example.test dropped before the answer; sending again (3 of 3)',
    ]);

    // Two stalls leave no try for a drop, and a drop leaves one for a stall.
    for (const errors of [
      [connectTimeout(), connectTimeout(), socketClosed()],
      [socketClosed(), connectTimeout(), connectTimeout()],
    ]) {
      const spent = failingThen(errors);
      await expect(retryingConnect(spent)('https://api.example.test/x')).rejects.toBe(errors[2]);
      expect(spent).toHaveBeenCalledTimes(CONNECT_ATTEMPTS);
    }
  });
});

/**
 * A server on this machine that closes, or resets, the connection of its first request without
 * answering, and answers the others: the errors undici really throws, not shaped ones.
 */
async function droppingServer(drop: 'close' | 'reset') {
  const methods: string[] = [];
  const server = createServer((request, response) => {
    methods.push(request.method ?? '');
    if (methods.length > 1) {
      response.end('ok');
    } else if (drop === 'close') {
      request.socket.destroy();
    } else {
      request.socket.resetAndDestroy();
    }
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}/x`,
    host: `127.0.0.1:${port}`,
    methods,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

describe('retryingConnect, with the real fetch and a server that drops the connection', () => {
  it.each(['close', 'reset'] as const)('sends a GET again when the server %ss it', async (drop) => {
    const server = await droppingServer(drop);
    try {
      const response = await retryingConnect()(server.url);
      expect(await response.text()).toBe('ok');
      expect(server.methods).toEqual(['GET', 'GET']);
      expect(warnings()).toEqual([
        `[http] connection to ${server.host} dropped before the answer; sending again (2 of 3)`,
      ]);
    } finally {
      await server.close();
    }
  });

  it('sends a POST without a key once, and throws what undici threw', async () => {
    const server = await droppingServer('close');
    try {
      const failure: unknown = await retryingConnect()(server.url, {
        method: 'POST',
        body: 'x',
      }).catch((error: unknown) => error);
      expect(failure).toBeInstanceOf(Error);
      expect((failure as Error).message).toBe('fetch failed');
      expect(((failure as Error).cause as { code?: unknown }).code).toBe('UND_ERR_SOCKET');
      expect(isDroppedConnection(failure)).toBe(true);
      expect(server.methods).toEqual(['POST']);
      expect(warnings()).toEqual([]);
    } finally {
      await server.close();
    }
  });
});

describe('the callers that cross the internet', () => {
  it("send an email again when Resend's connection never opened", async () => {
    const fetchImpl = failingThen([connectTimeout()], () => Response.json({ id: 'email_1' }));
    const id = await sendEmail(
      {
        apiKey: 're_test',
        from: 'MenuMesh <hello@menumesh.test>',
        baseUrl: 'https://resend.test',
        fetchImpl,
      },
      {
        to: ['owner@restaurant.test'],
        subject: 'Your code',
        html: '<p>123456</p>',
        text: '123456',
        idempotencyKey: 'signup/abc',
      },
    );
    expect(id).toBe('email_1');
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it('send an email again, under the same Idempotency-Key, when its connection dropped', async () => {
    const fetchImpl = failingThen([socketClosed()], () => Response.json({ id: 'email_1' }));
    const id = await sendEmail(
      {
        apiKey: 're_test',
        from: 'MenuMesh <hello@menumesh.test>',
        baseUrl: 'https://resend.test',
        fetchImpl,
      },
      {
        to: ['owner@restaurant.test'],
        subject: 'Your code',
        html: '<p>123456</p>',
        text: '123456',
        idempotencyKey: 'signup/abc',
      },
    );
    expect(id).toBe('email_1');
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    // Resend sends one email per key, so the second try can't send a second email.
    expect(
      fetchImpl.mock.calls.map(([, init]) => new Headers(init?.headers).get('Idempotency-Key')),
    ).toEqual(['signup/abc', 'signup/abc']);
  });

  it("check a Turnstile token again when siteverify's connection never opened", async () => {
    const fetchImpl = failingThen([connectTimeout()], () => Response.json({ success: true }));
    const config = { siteKey: 's', secretKey: 'k', verifyUrl: 'https://verify.test/v', fetchImpl };
    expect(await verifyTurnstile(config, 'token', null)).toBe(true);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it('never check a Turnstile token again after a drop: the token may be spent', async () => {
    const fetchImpl = failingThen([socketClosed()], () => Response.json({ success: true }));
    const config = { siteKey: 's', secretKey: 'k', verifyUrl: 'https://verify.test/v', fetchImpl };
    expect(await verifyTurnstile(config, 'token', null)).toBe(false);
    expect(fetchImpl).toHaveBeenCalledOnce();
  });

  it('ask a menu reader again when its connection never opened', async () => {
    const fetchImpl = failingThen([connectTimeout()], () => new Response('busy', { status: 503 }));
    await expect(
      chatCompletion({
        provider: {
          name: 'openrouter',
          baseUrl: 'https://openrouter.test/api/v1',
          apiKey: 'k',
          model: 'm',
        },
        messages: [{ role: 'user', content: 'Read this menu' }],
        jsonSchema: null,
        timeoutMs: 5_000,
        fetchImpl,
      }),
    ).rejects.toThrow('openrouter answered 503');
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it('never ask a menu reader again after a drop: the call may be paid for', async () => {
    const fetchImpl = failingThen([socketClosed()], () => new Response('busy', { status: 503 }));
    await expect(
      chatCompletion({
        provider: {
          name: 'openrouter',
          baseUrl: 'https://openrouter.test/api/v1',
          apiKey: 'k',
          model: 'm',
        },
        messages: [{ role: 'user', content: 'Read this menu' }],
        jsonSchema: null,
        timeoutMs: 5_000,
        fetchImpl,
      }),
    ).rejects.toThrow('openrouter could not be reached: fetch failed');
    expect(fetchImpl).toHaveBeenCalledOnce();
  });

  it("read the database again, as the health check's GET does, when its connection dropped", async () => {
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockRejectedValueOnce(socketClosed())
      .mockResolvedValueOnce(Response.json('ok'));
    const { data, error } = await createAdminClient().rpc('health_check', undefined, { get: true });
    expect(error).toBeNull();
    expect(data).toBe('ok');
    expect(fetchSpy).toHaveBeenCalledTimes(2);
    for (const [url, init] of fetchSpy.mock.calls) {
      expect(String(url)).toBe('https://db.example.test/rest/v1/rpc/health_check');
      expect(init?.method).toBe('GET');
    }
    // Sent again at once by the wrapper, not by supabase-js's own retry of a read, which waits a
    // second first and marks its tries.
    expect(new Headers(fetchSpy.mock.calls[1]![1]?.headers).has('X-Retry-Count')).toBe(false);
    expect(warnings()).toEqual([
      '[http] connection to db.example.test dropped before the answer; sending again (2 of 3)',
    ]);
  });

  it('never call a database function by POST again after a drop', async () => {
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockRejectedValueOnce(socketClosed())
      .mockResolvedValue(Response.json('ok'));
    const { data, error } = await createAdminClient().rpc('health_check');
    expect(data).toBeNull();
    expect(error?.message).toContain('fetch failed');
    expect(fetchSpy).toHaveBeenCalledOnce();
    expect(fetchSpy.mock.calls[0]![1]?.method).toBe('POST');
  });
});
