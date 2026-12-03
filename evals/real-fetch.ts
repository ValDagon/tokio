import type { FetchInit, FetchLike, FetchResponse } from 'sdk/fetch';

const DEFAULT_TIMEOUT_MS = 45_000;

type NodeFetchBody = NonNullable<Parameters<typeof globalThis.fetch>[1]>['body'];

function toRequestBody(body: FetchInit['body']): NodeFetchBody {
  if (body === undefined) return undefined;
  if (typeof body === 'string') return body;
  if (body instanceof ArrayBuffer) return body;
  if (body instanceof Uint8Array) return new Uint8Array(body);
  return JSON.stringify(body);
}

function toAsyncBody(stream: ReadableStream<Uint8Array> | null): AsyncIterable<Uint8Array> {
  if (!stream) {
    return {
      async *[Symbol.asyncIterator](): AsyncIterator<Uint8Array> {
        // empty stream
      },
    };
  }
  return {
    async *[Symbol.asyncIterator](): AsyncIterator<Uint8Array> {
      const reader = stream.getReader();
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (value) yield value;
        }
      } finally {
        reader.releaseLock();
      }
    },
  };
}

function wrapResponse(response: Response): FetchResponse {
  return {
    status: response.status,
    statusText: response.statusText,
    ok: response.ok,
    url: response.url,
    headers: {
      get: (name: string) => response.headers.get(name),
      has: (name: string) => response.headers.has(name),
      keys: () => response.headers.keys(),
      entries: () => response.headers.entries(),
    },
    body: toAsyncBody(response.body),
    get bodyUsed(): boolean {
      return response.bodyUsed;
    },
    async json<T = unknown>(): Promise<T> {
      return (await response.json()) as T;
    },
    async text(): Promise<string> {
      return await response.text();
    },
  };
}

const realFetchFn = async (url: string, init?: FetchInit): Promise<FetchResponse> => {
  const response = await globalThis.fetch(url, {
    method: init?.method,
    headers: init?.headers,
    body: toRequestBody(init?.body),
    signal: AbortSignal.timeout(DEFAULT_TIMEOUT_MS),
  });
  return wrapResponse(response);
};

export const fetch: FetchLike = Object.assign(realFetchFn, {
  body: {
    json: (value: unknown): string => JSON.stringify(value),
    form: (value: Record<string, unknown>): string => {
      const params = new URLSearchParams();
      for (const [key, val] of Object.entries(value)) {
        params.append(key, val === undefined || val === null ? '' : String(val));
      }
      return params.toString();
    },
    text: (value: string): string => value,
  },
});
