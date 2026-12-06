<script lang="ts">
  import { getResolvedLocale, t } from '../i18n/index.svelte';
  import type { KavitaLibrary } from '../kavita/types';

  let {
    baseUrl,
    accountUsername = null,
    libraries = [],
    savedBookCount = 0,
    localDownloadCount = 0,
    pendingSyncCount = 0,
  }: {
    baseUrl: string;
    accountUsername?: string | null | undefined;
    libraries?: readonly KavitaLibrary[] | undefined;
    savedBookCount?: number | undefined;
    localDownloadCount?: number | undefined;
    pendingSyncCount?: number | undefined;
  } = $props();

  const resolvedLocale = $derived(getResolvedLocale());
  const numberFormatter = $derived(new Intl.NumberFormat(resolvedLocale));
  const libraryNames = $derived(
    libraries.map(
      (library) => library.name?.trim() || t('library.fallbackLibraryName', { id: library.id }),
    ),
  );
  const formattedLibraries = $derived.by(() => {
    if (libraryNames.length === 0) return '';
    if (typeof Intl.ListFormat === 'function') {
      return new Intl.ListFormat(resolvedLocale, { style: 'short', type: 'unit' }).format(
        libraryNames,
      );
    }
    return libraryNames.join(', ');
  });
  const formattedLocalCounts = $derived.by(() => {
    const booksLabel = t(
      savedBookCount === 1 ? 'continuity.detail.booksOne' : 'continuity.detail.booksOther',
      { count: numberFormatter.format(savedBookCount) },
    );
    const downloadsLabel = t(
      localDownloadCount === 1
        ? 'continuity.detail.downloadsOne'
        : 'continuity.detail.downloadsOther',
      { count: numberFormatter.format(localDownloadCount) },
    );
    const syncLabel = t(
      pendingSyncCount === 1
        ? 'continuity.detail.pendingSyncOne'
        : 'continuity.detail.pendingSyncOther',
      { count: numberFormatter.format(pendingSyncCount) },
    );
    return `${booksLabel} · ${downloadsLabel} · ${syncLabel}`;
  });
</script>

<dl data-continuity-summary class="mt-1 grid gap-1.5 rounded-xl preset-tonal-surface p-3 text-xs">
  <div class="grid gap-0.5">
    <dt class="text-surface-600-400">{t('continuity.detail.server')}</dt>
    <dd class="break-url font-medium text-surface-950-50">{baseUrl}</dd>
  </div>
  <div class="grid gap-0.5">
    <dt class="text-surface-600-400">{t('continuity.detail.account')}</dt>
    <dd class="break-words font-medium text-surface-950-50">
      {accountUsername?.trim() || t('continuity.detail.accountUnverified')}
    </dd>
  </div>
  {#if formattedLibraries}
    <div class="grid gap-0.5">
      <dt class="text-surface-600-400">{t('continuity.detail.libraries')}</dt>
      <dd class="break-words font-medium text-surface-950-50">{formattedLibraries}</dd>
    </div>
  {/if}
  <div class="grid gap-0.5">
    <dt class="text-surface-600-400">{t('continuity.detail.localData')}</dt>
    <dd class="break-words font-medium tabular-nums text-surface-950-50">
      {formattedLocalCounts}
    </dd>
  </div>
</dl>
