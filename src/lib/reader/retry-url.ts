export function withEpubRetryParam(bookUrl: string, retry: number): string {
  const normalizedRetry = Math.max(1, Math.trunc(Math.abs(retry)) || 1);
  const retryValue = BigInt(normalizedRetry).toString();
  const hashIndex = bookUrl.indexOf('#');
  const withoutHash = hashIndex >= 0 ? bookUrl.slice(0, hashIndex) : bookUrl;
  const hash = hashIndex >= 0 ? bookUrl.slice(hashIndex) : '';
  const queryIndex = withoutHash.indexOf('?');
  const basePath = queryIndex >= 0 ? withoutHash.slice(0, queryIndex) : withoutHash;
  const params = new URLSearchParams(queryIndex >= 0 ? withoutHash.slice(queryIndex + 1) : '');
  params.set('retry', retryValue);
  return `${basePath}?${params.toString()}${hash}`;
}
