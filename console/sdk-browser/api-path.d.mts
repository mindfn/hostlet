export type ApiPathParamValue = string | number | boolean;
export type ApiPathParams = Readonly<Record<string, ApiPathParamValue>>;
export type ApiPathQueryScalar = string | number | boolean | null | undefined;
export type ApiPathQueryValue = ApiPathQueryScalar | readonly ApiPathQueryScalar[];
export type ApiPathQuery = URLSearchParams | Readonly<Record<string, ApiPathQueryValue>>;

/**
 * Build a same-origin API or mount path from a route pattern (`/api/.../:param`),
 * encoding each `:param` segment once and serializing optional query parameters.
 */
export function apiPath(pattern: string, params?: ApiPathParams | null, query?: ApiPathQuery | null): string;
