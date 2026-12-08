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

<dl
  data-continuity-summary
  class="mt-1 grid min-w-0 grid-cols-[minmax(0,1fr)] gap-1.5 rounded-xl preset-tonal-surface p-3 text-xs [overflow-wrap:anywhere]"
>
  <div class="grid min-w-0 grid-cols-[minmax(0,1fr)] gap-0.5">
    <dt class="min-w-0 text-surface-600-400 [overflow-wrap:anywhere]">
      {t('continuity.detail.server')}
    </dt>
    <dd class="break-url min-w-0 font-medium text-surface-950-50 [overflow-wrap:anywhere]">
      {baseUrl}
    </dd>
  </div>
  <div class="grid min-w-0 grid-cols-[minmax(0,1fr)] gap-0.5">
    <dt class="min-w-0 text-surface-600-400 [overflow-wrap:anywhere]">
      {t('continuity.detail.account')}
    </dt>
    <dd class="min-w-0 break-words font-medium text-surface-950-50 [overflow-wrap:anywhere]">
      {accountUsername?.trim() || t('continuity.detail.accountUnverified')}
    </dd>
  </div>
  {#if formattedLibraries}
    <div class="grid min-w-0 grid-cols-[minmax(0,1fr)] gap-0.5">
      <dt class="min-w-0 text-surface-600-400 [overflow-wrap:anywhere]">
        {t('continuity.detail.libraries')}
      </dt>
      <dd class="min-w-0 break-words font-medium text-surface-950-50 [overflow-wrap:anywhere]">
        {formattedLibraries}
      </dd>
    </div>
  {/if}
  <div class="grid min-w-0 grid-cols-[minmax(0,1fr)] gap-0.5">
    <dt class="min-w-0 text-surface-600-400 [overflow-wrap:anywhere]">
      {t('continuity.detail.localData')}
    </dt>
    <dd
      class="min-w-0 break-words font-medium tabular-nums text-surface-950-50 [overflow-wrap:anywhere]"
    >
      {formattedLocalCounts}
    </dd>
  </div>
</dl>
