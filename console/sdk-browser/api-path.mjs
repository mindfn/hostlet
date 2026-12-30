/**
 * Single cross-runtime builder for same-origin API and mount paths.
 * Matches `src/core/entry.ts` segment routing: every `:param` segment is
 * encoded once, empty/dot segments are rejected, and query values are
 * serialized with `URLSearchParams`.
 */
export function apiPath(pattern, params, query) {
  if (typeof pattern !== 'string' || !pattern.startsWith('/') || pattern.startsWith('//') || /[?#\\]/.test(pattern)) {
    throw new TypeError('Invalid API path pattern: ' + String(pattern));
  }
  if (params != null && (typeof params !== 'object' || Array.isArray(params))) {
    throw new TypeError('Invalid API path parameters');
  }
  const parts = pattern.split('/');
  for (let i = 1; i < parts.length; i++) {
    const segment = parts[i];
    if (!segment.startsWith(':')) continue;
    const name = segment.slice(1);
    if (!name || !params || !Object.hasOwn(params, name)) {
      throw new TypeError('Missing API path parameter: ' + name);
    }
    const raw = params[name];
    if (raw === undefined || raw === null) {
      throw new TypeError('Missing API path parameter: ' + name);
    }
    const value = String(raw);
    if (value === '' || value === '.' || value === '..') {
      throw new TypeError('Invalid API path parameter: ' + name);
    }
    parts[i] = encodeURIComponent(value);
  }
  let path = parts.join('/');
  if (query != null) {
    let search = '';
    if (query instanceof URLSearchParams || Object.prototype.toString.call(query) === '[object URLSearchParams]') {
      search = query.toString();
    } else if (typeof query === 'object' && !Array.isArray(query)) {
      const sp = new URLSearchParams();
      for (const [key, value] of Object.entries(query)) {
        if (value === undefined || value === null) continue;
        if (Array.isArray(value)) {
          for (const item of value) {
            if (item !== undefined && item !== null) sp.append(key, String(item));
          }
        } else {
          sp.append(key, String(value));
        }
      }
      search = sp.toString();
    } else {
      throw new TypeError('Invalid API query');
    }
    if (search) path += '?' + search;
  }
  return path;
}
