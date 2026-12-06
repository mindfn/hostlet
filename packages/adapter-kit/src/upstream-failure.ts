import type { TurnFailure, TurnFailureError } from 'hostlet/sdk';

/** Only codes from the client's error envelope belong here. */
export function upstreamCode(code: unknown): TurnFailure | undefined {
  switch (code) {
    case 'ECONNRESET': case 'ECONNREFUSED': case 'ENETUNREACH': case 'EHOSTUNREACH':
    case 'ETIMEDOUT': case 'ENOTFOUND': case 'EAI_AGAIN':
    case 'UND_ERR_CONNECT_TIMEOUT': case 'UND_ERR_HEADERS_TIMEOUT': case 'UND_ERR_SOCKET':
      return 'network';
    case 'authentication_error': case 'invalid_api_key': case 'insufficient_quota': case 'billing_error':
      return 'account';
    case 'model_not_found': case 'model_not_available': case 'server_error': case 'overloaded_error':
      return 'provider';
  }
}

export function upstreamStatus(status: unknown): TurnFailure | undefined {
  if (status === 401 || status === 402) return 'account';
  if (status === 407) return 'network';
  if (typeof status === 'number' && status >= 500 && status < 600) return 'provider';
}

/** Structured proof that an upstream failure is a rate limit, rather than another error carrying retry metadata. */
export function upstreamRateLimited(data: unknown): boolean {
  if (!plainObject(data)) return false;
  if (data.status === 429 || data.statusCode === 429) return true;
  const rateLimitCode = (value: unknown) => {
    switch (value) {
      case 'rate_limit': case 'rate_limit_error': case 'rate_limit_exceeded': case 'rate_limited':
      case 'too_many_requests': case 'resource_exhausted': case 'RESOURCE_EXHAUSTED': case 'usage_limit_exceeded':
        return true;
    }
    return false;
  };
  return rateLimitCode(data.code) || rateLimitCode(data.type);
}

const plainObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);
const numericText = (value: string) => /^\d+(?:\.\d+)?$/.test(value.trim()) ? Number(value) : undefined;
const positive = (value: unknown): number | undefined => {
  const number = typeof value === 'number' ? value : typeof value === 'string' ? numericText(value) : undefined;
  return typeof number === 'number' && Number.isFinite(number) && number > 0 ? number : undefined;
};
const absoluteTime = (value: unknown): number | undefined => {
  const numeric = typeof value === 'number' ? value : typeof value === 'string' ? numericText(value) : undefined;
  if (typeof numeric === 'number' && Number.isFinite(numeric) && numeric > 0) {
    if (numeric >= 1e12) return Math.trunc(numeric);
    if (numeric >= 1e9) return Math.trunc(numeric * 1000);
    return undefined;
  }
  if (typeof value === 'string' && numericText(value) === undefined) {
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) && parsed > 0 ? Math.trunc(parsed) : undefined;
  }
};
const headerValue = (headers: Record<string, unknown>, wanted: string): unknown => {
  for (const [name, value] of Object.entries(headers)) if (name.toLowerCase() === wanted) return value;
};

/** Read a retry time only from structured upstream metadata; vendor prose belongs to its adapter. */
export function upstreamRetryAt(data: unknown, now = Date.now()): number | undefined {
  if (!plainObject(data)) return undefined;
  for (const key of ['retryAt', 'resetAt', 'resetsAt', 'resets_at', 'reset_at']) {
    const at = absoluteTime(data[key]);
    if (at !== undefined) return at;
  }
  for (const key of ['retryAfterMs', 'retry_after_ms']) {
    const ms = positive(data[key]);
    if (ms !== undefined) return Math.trunc(now + ms);
  }
  const relativeSeconds = (value: unknown): number | undefined => {
    const seconds = positive(value);
    if (seconds !== undefined) return Math.trunc(now + seconds * 1000);
    if (typeof value === 'string') {
      const parsed = Date.parse(value);
      if (Number.isFinite(parsed) && parsed > 0) return Math.trunc(parsed);
    }
  };
  for (const key of ['retryAfter', 'retryAfterSeconds', 'retry_after', 'resets_in_seconds', 'reset_in_seconds']) {
    const at = relativeSeconds(data[key]);
    if (at !== undefined) return at;
  }
  if (plainObject(data.headers)) {
    const ms = positive(headerValue(data.headers, 'retry-after-ms'));
    if (ms !== undefined) return Math.trunc(now + ms);
    const at = relativeSeconds(headerValue(data.headers, 'retry-after'));
    if (at !== undefined) return at;
  }
}

export function classifiedError(error: unknown, failure: TurnFailure | undefined, FailureError: typeof TurnFailureError, retryAt?: number): unknown {
  return failure && error instanceof Error ? new FailureError(failure, error, retryAt) : error;
}
