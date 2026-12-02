<script lang="ts">
  import { Capacitor } from '@capacitor/core';
  import { Directory, Filesystem, type Encoding } from '@capacitor/filesystem';
  import {
    clearDiagnostics,
    exportDiagnostics,
    getDiagnosticCount,
    subscribeDiagnostics,
  } from '../diagnostics/log';
  import { t, translateDescriptor, type MessageDescriptor } from '../i18n/index.svelte';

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
  let diagnosticsMessage = $state<MessageDescriptor | null>(null);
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

  async function copyDiagnostics(): Promise<void> {
    diagnosticsMessage = null;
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
      diagnosticsMessage = { key: 'diagnostics.copied' };
    } catch {
      diagnosticsVisible = true;
      diagnosticsMessage = { key: 'diagnostics.copyUnavailable' };
    }
  }

  async function downloadDiagnostics(): Promise<void> {
    if (exporting) return;
    diagnosticsMessage = null;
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
        diagnosticsMessage = { key: 'diagnostics.savedToDocuments', params: { filename } };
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
        diagnosticsMessage = { key: 'diagnostics.downloadReviewHint' };
      }
    } catch {
      diagnosticsVisible = true;
      diagnosticsMessage = { key: 'diagnostics.downloadUnavailable' };
    } finally {
      exporting = false;
    }
  }

  function showDiagnostics(): void {
    diagnosticsVisible = !diagnosticsVisible;
  }

  function selectDiagnostics(): void {
    diagnosticsField?.focus();
    diagnosticsField?.select();
  }

  async function clearDiagnosticLog(): Promise<void> {
    diagnosticsMessage = null;
    await clearDiagnostics();
    if (!diagnosticsVisible) {
      diagnosticsOutput = '';
    }
    diagnosticsMessage = { key: 'diagnostics.cleared' };
  }

  const compactButtonClass = 'btn btn-sm btn-multiline min-h-11 preset-tonal-surface !text-sm';
  const settingsButtonClass = 'btn btn-multiline min-h-11 preset-tonal-surface';
  const settingsWideButtonClass = 'btn btn-multiline min-h-11 preset-tonal-surface mt-2 w-full';
</script>

{#snippet actionButton(label: string, className: string, onclick: () => void, disabled = false)}
  <button class={className} type="button" {disabled} {onclick}>
    {label}
  </button>
{/snippet}

{#snippet disclosureButton(className: string)}
  <button
    class={className}
    type="button"
    aria-expanded={diagnosticsVisible}
    aria-controls={resolvedPanelId}
    onclick={showDiagnostics}
  >
    {diagnosticsVisible ? t('diagnostics.hide') : t('diagnostics.view')}
  </button>
{/snippet}

{#snippet fallbackViewer()}
  <div
    id={resolvedPanelId}
    class={diagnosticsVisible ? 'mt-3 grid gap-2' : 'hidden'}
    hidden={!diagnosticsVisible}
  >
    {#if diagnosticsVisible}
      <p class={compact ? 'text-xs text-surface-700-300' : 'text-sm text-surface-700-300'}>
        {t('diagnostics.manualCopyHint')}
      </p>
      <textarea
        bind:this={diagnosticsField}
        class={compact
          ? 'input min-h-36 w-full font-mono text-xs'
          : 'input min-h-48 w-full font-mono text-xs'}
        readonly
        rows={compact ? 7 : 10}
        bind:value={diagnosticsOutput}
        aria-label={t('diagnostics.logAriaLabel')}
        onclick={selectDiagnostics}></textarea>
      {@render actionButton(
        t('diagnostics.selectAll'),
        compact
          ? 'btn btn-sm btn-multiline min-h-11 preset-tonal-surface justify-self-start !text-sm'
          : settingsButtonClass,
        selectDiagnostics,
      )}
    {/if}
  </div>
{/snippet}

{#snippet statusNotice()}
  <p
    class={compact
      ? diagnosticsMessage
        ? 'mt-2 break-words text-xs text-surface-800-200'
        : 'break-words text-xs text-surface-800-200'
      : diagnosticsMessage
        ? 'mt-2 break-words text-sm text-surface-700-300'
        : 'break-words text-sm text-surface-700-300'}
    role="status"
  >
    {diagnosticsMessage ? translateDescriptor(diagnosticsMessage) : ''}
  </p>
{/snippet}

{#if compact}
  <div class="min-w-0 rounded-xl border border-[var(--control-border)] p-3 text-left">
    <div class="flex flex-wrap items-baseline justify-between gap-2">
      <p class="text-xs font-medium uppercase tracking-wider text-surface-800-200">
        {t('diagnostics.compactTitle', { count: diagnosticCount })}
      </p>
      <p class="text-xs text-surface-700-300">
        {t('diagnostics.compactNote')}
      </p>
    </div>
    <div class="mt-2 flex flex-wrap gap-2">
      {@render actionButton(
        t('diagnostics.copy'),
        compactButtonClass,
        () => void copyDiagnostics(),
      )}
      {@render actionButton(
        t('diagnostics.download'),
        compactButtonClass,
        () => void downloadDiagnostics(),
        exporting,
      )}
      {@render disclosureButton(compactButtonClass)}
      {@render actionButton(
        t('diagnostics.clear'),
        compactButtonClass,
        () => void clearDiagnosticLog(),
      )}
    </div>
    {@render fallbackViewer()}
    {@render statusNotice()}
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
      {@render actionButton(
        t('diagnostics.copy'),
        settingsButtonClass,
        () => void copyDiagnostics(),
      )}
      {@render actionButton(
        t('diagnostics.download'),
        settingsButtonClass,
        () => void downloadDiagnostics(),
        exporting,
      )}
    </div>
    {@render disclosureButton(settingsWideButtonClass)}
    {@render fallbackViewer()}
    {@render actionButton(
      t('diagnostics.clear'),
      settingsWideButtonClass,
      () => void clearDiagnosticLog(),
    )}
    {@render statusNotice()}
  </section>
{/if}
