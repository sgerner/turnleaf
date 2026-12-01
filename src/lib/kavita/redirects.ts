export const MAX_REDIRECTS = 5;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const SENSITIVE_AUTH_QUERY =
  /^(?:api[_-]?key|x-api-key|authorization|auth|(?:access|refresh)[_-]?token|token|password|secret)$/i;

export type KavitaErrorCode =
  | 'redirect_https_to_http'
  | 'redirect_http_to_https'
  | 'redirect_cross_origin'
  | 'redirect_opaque'
  | 'redirect_unsupported_status'
  | 'redirect_missing_location'
  | 'redirect_invalid_location'
  | 'redirect_post_method_change'
  | 'redirect_too_many'
  | 'redirect_loop'
  | 'payload_invalid'
  | 'series_page_oversized'
  | 'series_page_repeated'
  | 'too_many_series'
  | 'too_many_series_pages'
  | 'progress_invalid'
  | 'timeout'
  | 'offline'
  | 'unreachable'
  | 'malformed_json'
  | 'auth_rejected'
  | 'http_status';

export interface KavitaErrorParams {
  readonly status?: number | undefined;
  readonly endpoint?: string | undefined;
  readonly context?: string | undefined;
}

export class KavitaError extends Error {
  readonly code: KavitaErrorCode;
  readonly params: KavitaErrorParams | undefined;
  readonly transportDenied: boolean;

  constructor(
    message: string,
    readonly kind: 'network' | 'authentication' | 'server' | 'invalid-response',
    readonly status?: number | undefined,
    codeOrTransportDenied?: KavitaErrorCode | boolean,
    params?: KavitaErrorParams,
    transportDenied = false,
  ) {
    super(message);
    this.name = 'KavitaError';
    const resolvedTransportDenied =
      typeof codeOrTransportDenied === 'boolean' ? codeOrTransportDenied : transportDenied;
    const explicitCode =
      typeof codeOrTransportDenied === 'string' ? codeOrTransportDenied : undefined;
    this.transportDenied = resolvedTransportDenied;
    this.code =
      explicitCode ??
      (kind === 'authentication'
        ? 'auth_rejected'
        : kind === 'network'
          ? resolvedTransportDenied
            ? 'offline'
            : 'unreachable'
          : kind === 'invalid-response'
            ? 'payload_invalid'
            : 'http_status');
    this.params = params ?? (status !== undefined ? { status } : undefined);
  }
}

export function hasSensitiveAuthQuery(url: URL): boolean {
  return [...url.searchParams.keys()].some((key) => SENSITIVE_AUTH_QUERY.test(key));
}

export function nativeHeader(
  headers: Record<string, unknown> | null | undefined,
  name: string,
): string | null {
  if (!headers || typeof headers !== 'object') return null;
  const match = Object.entries(headers).find(([key]) => key.toLowerCase() === name.toLowerCase());
  const value = match?.[1];
  if (typeof value === 'string') return value || null;
  if (Array.isArray(value) && typeof value[0] === 'string') return value[0] || null;
  return null;
}

export function assertSafeTransferTarget(
  rawUrl: string,
  serverOrigin?: string,
  invalidAddressMessage = 'Invalid Kavita download address.',
): { url: string; normalizedUrl: string; serverOrigin: string } {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error(invalidAddressMessage);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(invalidAddressMessage);
  }

  let expected: URL | null = null;
  if (serverOrigin !== undefined) {
    try {
      expected = new URL(serverOrigin);
    } catch {
      throw new Error('Invalid Kavita server origin.');
    }
    if (expected.protocol !== 'http:' && expected.protocol !== 'https:') {
      throw new Error('Invalid Kavita server origin.');
    }
  }

  const resolvedOrigin = expected ? expected.origin : parsed.origin;
  if (
    parsed.origin !== resolvedOrigin ||
    parsed.username ||
    parsed.password ||
    hasSensitiveAuthQuery(parsed)
  ) {
    const httpsToHttp = expected?.protocol === 'https:' && parsed.protocol === 'http:';
    const httpToHttps = expected?.protocol === 'http:' && parsed.protocol === 'https:';
    const message = httpsToHttp
      ? 'Kavita redirected from HTTPS to insecure HTTP. Check the server’s proxy configuration.'
      : httpToHttps
        ? 'Kavita redirected from HTTP to HTTPS. Update the saved address to its final HTTPS address.'
        : 'Kavita redirected to a different server. Update the saved address to its final address.';
    const code: KavitaErrorCode = httpsToHttp
      ? 'redirect_https_to_http'
      : httpToHttps
        ? 'redirect_http_to_https'
        : 'redirect_cross_origin';
    throw new KavitaError(message, 'server', undefined, code);
  }

  return {
    url: rawUrl,
    normalizedUrl: parsed.toString(),
    serverOrigin: resolvedOrigin,
  };
}

export function redirectTarget(
  status: number,
  location: string | null,
  currentUrl: string,
  serverOrigin: string,
  method: string,
  opaqueRedirect = false,
): string | null {
  if (opaqueRedirect) {
    throw new KavitaError(
      'Kavita redirected, but the browser could not safely verify the destination. Update the saved address to Kavita’s final address.',
      'server',
      undefined,
      'redirect_opaque',
    );
  }
  if (status >= 300 && status < 400 && !REDIRECT_STATUSES.has(status)) {
    throw new KavitaError(
      'Kavita returned a redirect type Turnleaf cannot follow. Update the saved address to the final API address.',
      'server',
      status,
      'redirect_unsupported_status',
      { status },
    );
  }
  if (!REDIRECT_STATUSES.has(status)) return null;
  if (!location) {
    throw new KavitaError(
      'Kavita redirected without a destination address.',
      'server',
      status,
      'redirect_missing_location',
      { status },
    );
  }

  let destination: URL;
  try {
    destination = new URL(location, currentUrl);
  } catch {
    throw new KavitaError(
      'Kavita returned an invalid redirect address.',
      'server',
      status,
      'redirect_invalid_location',
      { status },
    );
  }

  let current: URL | null;
  try {
    current = new URL(currentUrl);
  } catch {
    current = null;
  }

  if (
    (destination.protocol !== 'http:' && destination.protocol !== 'https:') ||
    (current?.protocol === 'https:' && destination.protocol === 'http:') ||
    destination.origin !== serverOrigin ||
    destination.username ||
    destination.password ||
    hasSensitiveAuthQuery(destination)
  ) {
    const httpToHttps = current?.protocol === 'http:' && destination.protocol === 'https:';
    const httpsToHttp = current?.protocol === 'https:' && destination.protocol === 'http:';
    const message = httpToHttps
      ? 'Kavita redirected from HTTP to HTTPS. Update the saved address to its final HTTPS address.'
      : httpsToHttp
        ? 'Kavita redirected from HTTPS to insecure HTTP. Check the server’s proxy configuration.'
        : 'Kavita redirected to a different server. Update the saved address to its final address.';
    const code: KavitaErrorCode = httpToHttps
      ? 'redirect_http_to_https'
      : httpsToHttp
        ? 'redirect_https_to_http'
        : 'redirect_cross_origin';
    throw new KavitaError(message, 'server', status, code, { status });
  }

  if (!['GET', 'HEAD'].includes(method.toUpperCase()) && [301, 302, 303].includes(status)) {
    throw new KavitaError(
      'Kavita redirected a POST request with a status that changes its method. Update the saved address to the final API address.',
      'server',
      status,
      'redirect_post_method_change',
      { status },
    );
  }

  return destination.toString();
}

export function assertRedirectLimit(count: number, status: number): void {
  if (count > MAX_REDIRECTS) {
    throw new KavitaError(
      'Kavita redirected too many times. Check the saved server address.',
      'server',
      status,
      'redirect_too_many',
      { status },
    );
  }
}

export interface RedirectState {
  currentUrl: string;
  readonly serverOrigin: string;
  readonly method: string;
  readonly visited: Set<string>;
  redirectCount: number;
}

export function createRedirectState(
  initialUrl: string,
  serverOrigin: string,
  method = 'GET',
  normalizedInitialUrl = initialUrl,
): RedirectState {
  return {
    currentUrl: initialUrl,
    serverOrigin,
    method,
    visited: new Set([normalizedInitialUrl]),
    redirectCount: 0,
  };
}

export function advanceRedirect(
  state: RedirectState,
  status: number,
  location: string | null,
  opaqueRedirect = false,
): string | null {
  const nextUrl = redirectTarget(
    status,
    location,
    state.currentUrl,
    state.serverOrigin,
    state.method,
    opaqueRedirect,
  );
  if (!nextUrl) return null;
  assertRedirectLimit(++state.redirectCount, status);
  if (state.visited.has(nextUrl)) {
    throw new KavitaError(
      'Kavita redirected in a loop. Check the saved server address.',
      'server',
      status,
      'redirect_loop',
      { status },
    );
  }
  state.visited.add(nextUrl);
  state.currentUrl = nextUrl;
  return nextUrl;
}
