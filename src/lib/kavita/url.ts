import { translate, type MessageDescriptor, type MessageKey } from '../i18n/index.svelte';

export class ServerUrlError extends Error {
  readonly descriptor: MessageDescriptor;

  constructor(descriptor: MessageDescriptor | MessageKey) {
    const resolved = typeof descriptor === 'string' ? { key: descriptor } : descriptor;
    super(translate('en', resolved.key, resolved.params));
    this.name = 'ServerUrlError';
    this.descriptor = resolved;
  }
}

export interface NormalizedServerUrl {
  baseUrl: string;
  insecure: boolean;
}

export function normalizeServerUrl(input: string): NormalizedServerUrl {
  const value = input.trim();
  if (!value) throw new ServerUrlError('url.error.empty');

  let url: URL;
  try {
    url = new URL(value.includes('://') ? value : `https://${value}`);
  } catch {
    throw new ServerUrlError('url.error.invalid');
  }

  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw new ServerUrlError('url.error.protocol');
  }
  if (url.username || url.password || url.search || url.hash) {
    throw new ServerUrlError('url.error.unsafeParts');
  }

  const path = url.pathname.replace(/\/+$/, '').replace(/\/api$/i, '');
  url.pathname = path || '/';

  return {
    baseUrl: url.toString().replace(/\/$/, ''),
    insecure: url.protocol === 'http:',
  };
}
