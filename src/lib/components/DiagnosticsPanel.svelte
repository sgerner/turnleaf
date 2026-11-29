<script lang="ts">
  import { Capacitor } from '@capacitor/core';
  import { Directory, Filesystem, type Encoding } from '@capacitor/filesystem';
  import {
    clearDiagnostics,
    exportDiagnostics,
    getDiagnosticCount,
    subscribeDiagnostics,
  } from '../diagnostics/log';
  import { t } from '../i18n/index.svelte';

  const UTF8 = 'utf8' as Encoding;

  const uid = $props.id();

  let {
    kavitaVersion = null,
    compact = false,
    panelId,
  }: {
    kavitaVersion?: string | null | undefined;
    compact?: boolean | undefined;
    panelId?: string | undefined;
  } = $props();

  const resolvedPanelId = $derived(panelId || `diagnostics-panel-${uid}`);

  let diagnosticCount = $state(getDiagnosticCount());
  let diagnosticsVisible = $state(false);
  let diagnosticsOutput = $state('');
  let diagnosticsMessage = $state('');
  let exporting = $state(false);
  let diagnosticsField = $state<HTMLTextAreaElement | null>(null);

  function platformName(): string {
    return Capacitor.getPlatform?.() ?? (Capacitor.isNativePlatform() ? 'native' : 'web');
  }

  function diagnosticsText(): string {
    return exportDiagnostics({
      appVersion: __APP_VERSION__,
      platform: platformName(),
      kavitaVersion,
    });
  }

  $effect(() =>
    subscribeDiagnostics((count) => {
      diagnosticCount = count;
      if (diagnosticsVisible) {
        diagnosticsOutput = diagnosticsText();
      }
    }),
  );

  $effect(() => {
    if (diagnosticsVisible) {
      diagnosticsOutput = exportDiagnostics({
        appVersion: __APP_VERSION__,
        platform: platformName(),
        kavitaVersion,
      });
    }
  });

  async function copyDiagnostics(): Promise<void> {
    diagnosticsMessage = '';
    diagnosticsOutput = diagnosticsText();
    try {
      const text = diagnosticsOutput;
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(text);
      } else {
        const field = document.createElement('textarea');
        field.value = text;
        field.setAttribute('readonly', '');
        field.style.position = 'fixed';
        field.style.opacity = '0';
        document.body.appendChild(field);
        let copied = false;
        try {
          field.select();
          copied = document.execCommand('copy');
        } finally {
          field.remove();
        }
        if (!copied) throw new Error('Clipboard unavailable');
      }
      diagnosticsMessage = t('diagnostics.copied');
    } catch {
      diagnosticsVisible = true;
      diagnosticsMessage = t('diagnostics.copyUnavailable');
    }
  }

  async function downloadDiagnostics(): Promise<void> {
    if (exporting) return;
    diagnosticsMessage = '';
    diagnosticsOutput = diagnosticsText();
    exporting = true;
    try {
      if (Capacitor.isNativePlatform()) {
        const filename = `turnleaf-diagnostics-${Date.now()}.txt`;
        await Filesystem.writeFile({
          path: filename,
          data: diagnosticsOutput,
          directory: Directory.Documents,
          encoding: UTF8,
        });
        diagnosticsMessage = t('diagnostics.savedToDocuments', { filename });
      } else {
        const file = new Blob([diagnosticsOutput], { type: 'text/plain;charset=utf-8' });
        const url = URL.createObjectURL(file);
        const link = document.createElement('a');
        link.href = url;
        link.download = 'turnleaf-diagnostics.txt';
        document.body.append(link);
        link.click();
        link.remove();
        window.setTimeout(() => URL.revokeObjectURL(url), 30_000);
        diagnosticsVisible = true;
        diagnosticsMessage = t('diagnostics.downloadReviewHint');
      }
    } catch {
      diagnosticsVisible = true;
      diagnosticsMessage = t('diagnostics.downloadUnavailable');
    } finally {
      exporting = false;
    }
  }

  function showDiagnostics(): void {
    diagnosticsOutput = diagnosticsText();
    diagnosticsVisible = !diagnosticsVisible;
  }

  function selectDiagnostics(): void {
    diagnosticsField?.focus();
    diagnosticsField?.select();
  }

  async function clearDiagnosticLog(): Promise<void> {
    diagnosticsMessage = '';
    await clearDiagnostics();
    diagnosticsOutput = diagnosticsText();
    diagnosticsMessage = t('diagnostics.cleared');
  }
</script>

{#if compact}
  <div class="min-w-0 rounded-xl border border-surface-500/25 p-3 text-left">
    <div class="flex flex-wrap items-baseline justify-between gap-2">
      <p class="text-xs font-medium uppercase tracking-wider text-surface-800-200">
        {t('diagnostics.compactTitle', { count: diagnosticCount })}
      </p>
      <p class="text-xs text-surface-700-300">
        {t('diagnostics.compactNote')}
      </p>
    </div>
    <div class="mt-2 flex flex-wrap gap-2">
      <button
        class="btn btn-sm btn-multiline min-h-11 preset-tonal-surface !text-sm"
        type="button"
        onclick={() => void copyDiagnostics()}
      >
        {t('diagnostics.copy')}
      </button>
      <button
        class="btn btn-sm btn-multiline min-h-11 preset-tonal-surface !text-sm"
        type="button"
        disabled={exporting}
        onclick={() => void downloadDiagnostics()}
      >
        {t('diagnostics.download')}
      </button>
      <button
        class="btn btn-sm btn-multiline min-h-11 preset-tonal-surface !text-sm"
        type="button"
        aria-expanded={diagnosticsVisible}
        aria-controls={resolvedPanelId}
        onclick={showDiagnostics}
      >
        {diagnosticsVisible ? t('diagnostics.hide') : t('diagnostics.view')}
      </button>
      <button
        class="btn btn-sm btn-multiline min-h-11 preset-tonal-surface !text-sm"
        type="button"
        onclick={() => void clearDiagnosticLog()}
      >
        {t('diagnostics.clear')}
      </button>
    </div>
    {#if diagnosticsVisible}
      <div id={resolvedPanelId} class="mt-3 grid gap-2">
        <p class="text-xs text-surface-700-300">
          {t('diagnostics.manualCopyHint')}
        </p>
        <textarea
          bind:this={diagnosticsField}
          class="input min-h-36 w-full font-mono text-xs"
          readonly
          rows="7"
          bind:value={diagnosticsOutput}
          aria-label={t('diagnostics.logAriaLabel')}
          onclick={selectDiagnostics}></textarea>
        <button
          class="btn btn-sm btn-multiline min-h-11 preset-tonal-surface justify-self-start !text-sm"
          type="button"
          onclick={selectDiagnostics}
        >
          {t('diagnostics.selectAll')}
        </button>
      </div>
    {/if}
    <p
      class="break-words text-xs text-surface-800-200"
      class:mt-2={Boolean(diagnosticsMessage)}
      role="status"
    >
      {diagnosticsMessage}
    </p>
  </div>
{:else}
  <section class="mt-7" aria-labelledby="library-settings-diagnostics-title">
    <h3 id="library-settings-diagnostics-title" class="text-lg font-medium">
      {t('diagnostics.title')}
    </h3>
    <p class="mt-1 text-sm text-surface-700-300">
      {t('diagnostics.description')}
    </p>
    <div class="mt-3 grid grid-cols-[repeat(auto-fit,minmax(min(100%,8rem),1fr))] gap-2">
      <button
        class="btn btn-multiline min-h-11 preset-tonal-surface"
        type="button"
        onclick={() => void copyDiagnostics()}
      >
        {t('diagnostics.copy')}
      </button>
      <button
        class="btn btn-multiline min-h-11 preset-tonal-surface"
        type="button"
        disabled={exporting}
        onclick={() => void downloadDiagnostics()}
      >
        {t('diagnostics.download')}
      </button>
    </div>
    <button
      class="btn btn-multiline min-h-11 preset-tonal-surface mt-2 w-full"
      type="button"
      aria-expanded={diagnosticsVisible}
      aria-controls={resolvedPanelId}
      onclick={showDiagnostics}
    >
      {diagnosticsVisible ? t('diagnostics.hide') : t('diagnostics.view')}
    </button>
    {#if diagnosticsVisible}
      <div id={resolvedPanelId} class="mt-3 grid gap-2">
        <p class="text-sm text-surface-700-300">
          {t('diagnostics.manualCopyHint')}
        </p>
        <textarea
          bind:this={diagnosticsField}
          class="input min-h-48 w-full font-mono text-xs"
          readonly
          rows="10"
          bind:value={diagnosticsOutput}
          aria-label={t('diagnostics.logAriaLabel')}
          onclick={selectDiagnostics}></textarea>
        <button
          class="btn btn-multiline min-h-11 preset-tonal-surface"
          type="button"
          onclick={selectDiagnostics}
        >
          {t('diagnostics.selectAll')}
        </button>
      </div>
    {/if}
    <button
      class="btn btn-multiline min-h-11 preset-tonal-surface mt-2 w-full"
      type="button"
      onclick={() => void clearDiagnosticLog()}
    >
      {t('diagnostics.clear')}
    </button>
    <p
      class="break-words text-sm text-surface-700-300"
      class:mt-2={Boolean(diagnosticsMessage)}
      role="status"
    >
      {diagnosticsMessage}
    </p>
  </section>
{/if}
