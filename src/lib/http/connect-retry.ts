/**
 * Sends a request again when its connection never opened (docs/DECISIONS.md VPS-169).
 *
 * Node's fetch gives up on a connection whose TCP or TLS handshake hasn't finished in 10 s, with
 * the cause UND_ERR_CONNECT_TIMEOUT. Nothing of the request has left by then, so sending it again
 * is safe whatever its method, and a new connection usually takes another path. Since 2026-12-19
 * a few percent of the server's new connections to Cloudflare-fronted hosts stall that way:
 * hosted Supabase (staging's database), Resend, OpenRouter and Turnstile. No other failure is
 * sent again: a reset or a closed socket can come after the request went out.
 */

const CONNECT_TIMEOUT = 'UND_ERR_CONNECT_TIMEOUT';

/** Tries in all, the first included. */
export const CONNECT_ATTEMPTS = 3;

/** Whether an error, or one of its causes, is fetch's connect timeout. */
export function isConnectTimeout(error: unknown): boolean {
  let current = error;
  for (let depth = 0; depth < 5 && typeof current === 'object' && current !== null; depth += 1) {
    if ((current as { code?: unknown }).code === CONNECT_TIMEOUT) return true;
    current = (current as { cause?: unknown }).cause;
  }
  return false;
}

/**
 * A fetch that sends a request up to `attempts` times while its connection never opens. A body
 * that can be read only once (a stream, or a Request's own) goes once, and so does a request
 * whose signal has aborted.
 */
export function retryingConnect(
  fetchImpl: typeof fetch = (...args) => fetch(...args),
  attempts: number = CONNECT_ATTEMPTS,
): typeof fetch {
  return async (input, init) => {
    for (let attempt = 1; ; attempt += 1) {
      try {
        return await fetchImpl(input, init);
      } catch (error) {
        if (attempt >= attempts || !isConnectTimeout(error) || !canSendAgain(input, init)) {
          throw error;
        }
        // A warning, not an error: Sentry's console capture takes errors, and a retry that works
        // is nothing to act on. The host only, never the path or query.
        console.warn(
          `[http] no connection to ${hostOf(input)} in time; sending again (${attempt + 1} of ${attempts})`,
        );
      }
    }
  };
}

function canSendAgain(input: RequestInfo | URL, init: RequestInit | undefined): boolean {
  const signal = init?.signal ?? (input instanceof Request ? input.signal : undefined);
  if (signal?.aborted) return false;
  if (input instanceof Request && input.body !== null) return false;
  return !(init?.body instanceof ReadableStream);
}

function hostOf(input: RequestInfo | URL): string {
  try {
    return new URL(input instanceof Request ? input.url : String(input)).host;
  } catch {
    return 'the server';
  }
}
