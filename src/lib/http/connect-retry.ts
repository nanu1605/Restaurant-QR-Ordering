/**
 * Sends a request again when its connection never opened (docs/DECISIONS.md VPS-169), and once
 * when its connection dropped before the answer, if sending it twice does no harm (VPS-170).
 *
 * Node's fetch gives up on a connection whose TCP or TLS handshake hasn't finished in 10 s, with
 * the cause UND_ERR_CONNECT_TIMEOUT. Nothing of the request has left by then, so sending it again
 * is safe whatever its method, and a new connection usually takes another path. Since 2026-12-19
 * a few percent of the server's new connections to Cloudflare-fronted hosts stall that way:
 * hosted Supabase (staging's database), Resend, OpenRouter and Turnstile.
 *
 * A connection that closes or resets before the answer (UND_ERR_SOCKET, ECONNRESET) may have
 * carried the request already, so that goes again once, and only for a read (GET or HEAD) or a
 * request with an Idempotency-Key, which the server acts on once however often it comes. A
 * Turnstile check (a one-use token) or a menu reader's call (paid) goes once. No other failure is
 * sent again.
 */

const CONNECT_TIMEOUT = 'UND_ERR_CONNECT_TIMEOUT';
/** undici's "other side closed", and a reset. */
const DROPPED = ['UND_ERR_SOCKET', 'ECONNRESET'];

/** Tries in all, the first included. */
export const CONNECT_ATTEMPTS = 3;

/** Whether an error, or one of its causes, has one of these codes. */
function hasCode(error: unknown, codes: readonly string[]): boolean {
  let current = error;
  for (let depth = 0; depth < 5 && typeof current === 'object' && current !== null; depth += 1) {
    const { code } = current as { code?: unknown };
    if (typeof code === 'string' && codes.includes(code)) return true;
    current = (current as { cause?: unknown }).cause;
  }
  return false;
}

/** Whether an error, or one of its causes, is fetch's connect timeout. */
export function isConnectTimeout(error: unknown): boolean {
  return hasCode(error, [CONNECT_TIMEOUT]);
}

/** Whether an error, or one of its causes, is a connection that closed or reset under it. */
export function isDroppedConnection(error: unknown): boolean {
  return hasCode(error, DROPPED);
}

/**
 * A fetch that sends a request up to `attempts` times while its connection never opens, one of
 * those tries going after a connection that dropped before the answer when the request is safe to
 * repeat. A body that can be read only once (a stream, or a Request's own) goes once, and so does
 * a request whose signal has aborted.
 */
export function retryingConnect(
  fetchImpl: typeof fetch = (...args) => fetch(...args),
  attempts: number = CONNECT_ATTEMPTS,
): typeof fetch {
  return async (input, init) => {
    let resentAfterDrop = false;
    for (let attempt = 1; ; attempt += 1) {
      try {
        // Only a failure before fetch resolves, so before the answer's headers, comes to the
        // catch. A connection that drops while the body is read fails that read, after this has
        // returned, and nothing sends it again.
        return await fetchImpl(input, init);
      } catch (error) {
        if (attempt >= attempts || !canSendAgain(input, init)) throw error;
        // Warnings, not errors: Sentry's console capture takes errors, and a retry that works is
        // nothing to act on. The host only, never the path or query. Each in words of its own, so
        // the logs count stalled connections and dropped ones apart.
        if (isConnectTimeout(error)) {
          console.warn(
            `[http] no connection to ${hostOf(input)} in time; sending again (${attempt + 1} of ${attempts})`,
          );
        } else if (!resentAfterDrop && isDroppedConnection(error) && safeToRepeat(input, init)) {
          resentAfterDrop = true;
          console.warn(
            `[http] connection to ${hostOf(input)} dropped before the answer; sending again (${attempt + 1} of ${attempts})`,
          );
        } else {
          throw error;
        }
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

/**
 * Whether a request that may have reached the server can go again: a read (GET or HEAD), or a
 * request with an Idempotency-Key, which the server acts on once.
 */
function safeToRepeat(input: RequestInfo | URL, init: RequestInit | undefined): boolean {
  const method = init?.method ?? (input instanceof Request ? input.method : 'GET');
  if (['GET', 'HEAD'].includes(method.toUpperCase())) return true;
  // As fetch does: headers in init replace those a Request carries.
  const headers = new Headers(
    init?.headers ?? (input instanceof Request ? input.headers : undefined),
  );
  return Boolean(headers.get('Idempotency-Key'));
}

function hostOf(input: RequestInfo | URL): string {
  try {
    return new URL(input instanceof Request ? input.url : String(input)).host;
  } catch {
    return 'the server';
  }
}
