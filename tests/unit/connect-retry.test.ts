import { beforeEach, describe, expect, it, vi } from 'vitest';

import { sendEmail } from '@/lib/email/resend';
import { CONNECT_ATTEMPTS, isConnectTimeout, retryingConnect } from '@/lib/http/connect-retry';
import { verifyTurnstile } from '@/lib/turnstile';
import { chatCompletion } from '@/lib/vision/openai-compatible';

// A request whose connection never opened goes again; nothing else does (docs/DECISIONS.md VPS-169).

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
    for (const error of [
      socketClosed(),
      new TypeError('fetch failed'),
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

  it("check a Turnstile token again when siteverify's connection never opened", async () => {
    const fetchImpl = failingThen([connectTimeout()], () => Response.json({ success: true }));
    const config = { siteKey: 's', secretKey: 'k', verifyUrl: 'https://verify.test/v', fetchImpl };
    expect(await verifyTurnstile(config, 'token', null)).toBe(true);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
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
});
