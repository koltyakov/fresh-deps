import { currentRequestSignal, withHttpSlot } from './requests';

export class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly retryAt?: number
  ) {
    super(message);
  }
}

export interface RequestOptions {
  timeoutMs: number;
  headers?: Record<string, string>;
  method?: 'POST';
  body?: string;
  signal?: AbortSignal;
  redirect?: 'error';
}

/**
 * Fetches JSON. Returns undefined for 404 so callers can treat "unknown package"
 * as a normal outcome rather than an error.
 */
export async function fetchJson<T>(url: string, options: RequestOptions): Promise<T | undefined> {
  return request(url, options, 'application/json', (response) => response.json() as Promise<T>);
}

export async function fetchText(url: string, options: RequestOptions): Promise<string | undefined> {
  return request(url, options, 'application/xml, text/xml', (response) => response.text());
}

const cooldowns = new Map<string, number>();

function throwIfCoolingDown(origin: string): void {
  const retryAt = cooldowns.get(origin);
  if (retryAt && retryAt > Date.now())
    throw new HttpError(
      429,
      `Registry rate limited until ${new Date(retryAt).toISOString()}`,
      retryAt
    );
}

/** Hold the shared slot through body consumption, including error and headers-only responses. */
export async function readHttpResponse<T>(
  url: string,
  options: RequestOptions,
  read: (response: Response) => T | Promise<T>
): Promise<T> {
  const origin = new URL(url).origin;
  // Fail fast without queueing for a slot, then recheck in case a queued peer hit the limit.
  throwIfCoolingDown(origin);
  const inherited = currentRequestSignal();
  const { timeoutMs, signal: explicit, ...init } = options;
  const signal =
    inherited && explicit && inherited !== explicit
      ? AbortSignal.any([inherited, explicit])
      : (inherited ?? explicit);
  return withHttpSlot(signal, async () => {
    throwIfCoolingDown(origin);
    const timeout = AbortSignal.timeout(timeoutMs);
    const response = await fetch(url, {
      ...init,
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    });
    try {
      return await read(response);
    } finally {
      // Releasing an unread body is cleanup only; an errored stream must not replace the result.
      if (!response.bodyUsed) await response.body?.cancel().catch(() => {});
    }
  });
}

export async function request<T>(
  url: string,
  options: RequestOptions,
  accept: string,
  read: (response: Response) => T | Promise<T>
): Promise<T | undefined> {
  const origin = new URL(url).origin;
  const githubToken =
    origin === 'https://api.github.com'
      ? process.env.FRESH_DEPS_GITHUB_TOKEN || process.env.GH_TOKEN || process.env.GITHUB_TOKEN
      : undefined;
  return readHttpResponse(
    url,
    {
      ...options,
      headers: {
        accept,
        'user-agent': 'vscode-fresh-deps',
        ...(githubToken ? { authorization: `Bearer ${githubToken}` } : {}),
        ...options.headers,
      },
    },
    (response) => {
      if (response.status === 404 || response.status === 410) {
        return undefined;
      }
      if (!response.ok && response.status !== 304) {
        const after = response.headers.get('retry-after');
        const reset = response.headers.get('x-ratelimit-reset');
        const until = after
          ? /^\d+$/.test(after)
            ? Date.now() + Number(after) * 1000
            : Date.parse(after)
          : response.headers.get('x-ratelimit-remaining') === '0' && reset
            ? Number(reset) * 1000
            : undefined;
        if ((response.status === 403 || response.status === 429) && until && Number.isFinite(until))
          cooldowns.set(origin, until);
        throw new HttpError(
          response.status,
          `${response.status} ${response.statusText}${until && Number.isFinite(until) ? `; retry after ${new Date(until).toISOString()}` : ''}`,
          until
        );
      }
      return read(response);
    }
  );
}
