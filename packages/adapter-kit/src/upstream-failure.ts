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

export function classifiedError(error: unknown, failure: TurnFailure | undefined, FailureError: typeof TurnFailureError): unknown {
  return failure && error instanceof Error ? new FailureError(failure, error) : error;
}
