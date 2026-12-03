import {
  isMessageKey,
  translate,
  type MessageDescriptor,
  type MessageKey,
} from '../i18n/index.svelte';

export const MAX_REDIRECTS = 5;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const SENSITIVE_AUTH_QUERY =
  /^(?:api[_-]?key|x-api-key|authorization|auth|(?:access|refresh)[_-]?token|token|password|secret)$/i;

const REDIRECT_KEYS = [
  'kavita.error.redirectHttpsToHttp',
  'kavita.error.redirectHttpToHttps',
  'kavita.error.redirectDifferentServer',
  'kavita.error.redirectOpaque',
  'kavita.error.redirectUnsupportedStatus',
  'kavita.error.redirectMissingLocation',
  'kavita.error.redirectInvalidLocation',
  'kavita.error.redirectPostMethodChanged',
  'kavita.error.redirectTooMany',
  'kavita.error.redirectLoop',
] as const satisfies readonly MessageKey[];

const CANONICAL_REDIRECT_DESCRIPTORS: ReadonlyMap<string, MessageDescriptor> = new Map(
  REDIRECT_KEYS.map((key) => [translate('en', key), { key }]),
);

function isMessageDescriptorOption(
  value: MessageDescriptor | ErrorOptions | undefined,
): value is MessageDescriptor {
  return (
    typeof value === 'object' &&
    value !== null &&
    'key' in value &&
    typeof (value as { key?: unknown }).key === 'string'
  );
}

export class KavitaError extends Error {
  readonly descriptor?: MessageDescriptor | undefined;

  constructor(
    messageOrDescriptor: string | MessageDescriptor,
    readonly kind: 'network' | 'authentication' | 'server' | 'invalid-response',
    readonly status?: number | undefined,
    readonly transportDenied = false,
    descriptorOrOptions?: MessageDescriptor | ErrorOptions | undefined,
    options?: ErrorOptions | undefined,
  ) {
    const explicitDescriptor = isMessageDescriptorOption(descriptorOrOptions)
      ? descriptorOrOptions
      : undefined;
    const resolvedOptions = isMessageDescriptorOption(descriptorOrOptions)
      ? options
      : (options ?? descriptorOrOptions);
    const resolvedDescriptor =
      typeof messageOrDescriptor === 'object'
        ? messageOrDescriptor
        : isMessageKey(messageOrDescriptor)
          ? { key: messageOrDescriptor }
          : (explicitDescriptor ?? CANONICAL_REDIRECT_DESCRIPTORS.get(messageOrDescriptor));
    const resolvedMessage =
      typeof messageOrDescriptor === 'string' && !isMessageKey(messageOrDescriptor)
        ? messageOrDescriptor
        : translate('en', resolvedDescriptor!.key, resolvedDescriptor!.params);
    super(resolvedMessage, resolvedOptions);
    this.descriptor = resolvedDescriptor;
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
    const key: MessageKey =
      expected?.protocol === 'https:' && parsed.protocol === 'http:'
        ? 'kavita.error.redirectHttpsToHttp'
        : expected?.protocol === 'http:' && parsed.protocol === 'https:'
          ? 'kavita.error.redirectHttpToHttps'
          : 'kavita.error.redirectDifferentServer';
    throw new KavitaError(key, 'server');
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
    throw new KavitaError('kavita.error.redirectOpaque', 'server');
  }
  if (status >= 300 && status < 400 && !REDIRECT_STATUSES.has(status)) {
    throw new KavitaError('kavita.error.redirectUnsupportedStatus', 'server', status);
  }
  if (!REDIRECT_STATUSES.has(status)) return null;
  if (!location) {
    throw new KavitaError('kavita.error.redirectMissingLocation', 'server', status);
  }

  let current: URL;
  let destination: URL;
  try {
    current = new URL(currentUrl);
    destination = new URL(location, current);
  } catch {
    throw new KavitaError('kavita.error.redirectInvalidLocation', 'server', status);
  }

  if (
    (destination.protocol !== 'http:' && destination.protocol !== 'https:') ||
    (current.protocol === 'https:' && destination.protocol === 'http:') ||
    destination.origin !== serverOrigin ||
    destination.username ||
    destination.password ||
    hasSensitiveAuthQuery(destination)
  ) {
    const key: MessageKey =
      current.protocol === 'http:' && destination.protocol === 'https:'
        ? 'kavita.error.redirectHttpToHttps'
        : current.protocol === 'https:' && destination.protocol === 'http:'
          ? 'kavita.error.redirectHttpsToHttp'
          : 'kavita.error.redirectDifferentServer';
    throw new KavitaError(key, 'server', status);
  }

  if (!['GET', 'HEAD'].includes(method.toUpperCase()) && [301, 302, 303].includes(status)) {
    throw new KavitaError('kavita.error.redirectPostMethodChanged', 'server', status);
  }

  return destination.toString();
}

export function assertRedirectLimit(count: number, status: number): void {
  if (count > MAX_REDIRECTS) {
    throw new KavitaError('kavita.error.redirectTooMany', 'server', status);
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
    throw new KavitaError('kavita.error.redirectLoop', 'server', status);
  }
  state.visited.add(nextUrl);
  state.currentUrl = nextUrl;
  return nextUrl;
}
