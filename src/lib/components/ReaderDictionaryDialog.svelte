<script lang="ts">
  import { onDestroy, onMount, untrack } from 'svelte';
  import { activeElement, focusModal, restoreModalFocus } from '../a11y/modal-focus';
  import type { DefineOutcome } from '../dictionary/dictionary-service';
  import { ONLINE_DICTIONARY_HOST } from '../dictionary/online-dictionary';
  import { t } from '../i18n/index.svelte';
  import DialogShell from './DialogShell.svelte';

  let {
    term,
    define,
    allowOnline,
    opener = undefined,
    fallbackFocus = undefined,
    inert = false,
    dialogElement = $bindable<HTMLElement | null>(null),
    onClose,
  }: {
    term: string;
    /** Resolves the definition outcome; the dialog shows loading meanwhile. */
    define: (term: string, signal: AbortSignal) => Promise<DefineOutcome>;
    /** Persists consent to online lookups. */
    allowOnline: () => Promise<void>;
    opener?: HTMLElement | null | undefined;
    fallbackFocus?: (() => HTMLElement | null) | undefined;
    inert?: boolean | undefined;
    dialogElement?: HTMLElement | null | undefined;
    onClose: () => void;
  } = $props();

  const dialogId = $props.id();
  const titleId = `${dialogId}-title`;
  const capturedOpener = untrack(() => (opener !== undefined ? opener : activeElement()));
  let outcome = $state<DefineOutcome | null>(null);
  let controller: AbortController | null = null;

  async function run(): Promise<void> {
    controller?.abort();
    const current = new AbortController();
    controller = current;
    outcome = null;
    try {
      const next = await define(term, current.signal);
      if (!current.signal.aborted) outcome = next;
    } catch {
      if (!current.signal.aborted) outcome = { kind: 'error', reason: 'failed' };
    }
  }

  async function allowAndLookUp(): Promise<void> {
    await allowOnline();
    await run();
  }

  onMount(() => {
    focusModal(() => dialogElement);
    void run();
  });

  onDestroy(() => {
    controller?.abort();
    restoreModalFocus(capturedOpener, fallbackFocus);
  });
</script>

<DialogShell
  id="reader-dictionary"
  labelledBy={titleId}
  width="md"
  {inert}
  bind:dialogElement
  {onClose}
>
  {#snippet header()}
    <div class="flex min-w-0 items-start justify-between gap-3">
      <div class="min-w-0">
        <p class="text-xs font-medium tracking-wide text-surface-700-300 uppercase">
          {t('dictionary.title')}
        </p>
        <h2 id={titleId} class="min-w-0 font-serif text-2xl [overflow-wrap:anywhere]" dir="auto">
          {outcome?.kind === 'result' ? outcome.result.term : term}
        </h2>
        {#if outcome?.kind === 'result' && outcome.result.phonetic}
          <p class="text-sm text-surface-700-300" dir="ltr">{outcome.result.phonetic}</p>
        {/if}
      </div>
      <button
        class="btn btn-sm preset-tonal-surface min-h-11 min-w-11 shrink-0"
        type="button"
        onclick={onClose}
      >
        {t('common.close')}
      </button>
    </div>
  {/snippet}

  <div class="grid min-w-0 gap-3 text-sm" aria-live="polite">
    {#if outcome === null}
      <p class="text-surface-700-300" role="status">{t('dictionary.loading')}</p>
    {:else if outcome.kind === 'needs-consent'}
      <p>{t('dictionary.consentBody', { host: ONLINE_DICTIONARY_HOST })}</p>
      <div class="flex flex-wrap justify-end gap-2">
        <button
          class="btn preset-filled-primary-700-300 min-h-11 min-w-11"
          type="button"
          data-dictionary-allow-online
          onclick={() => void allowAndLookUp()}
        >
          {t('dictionary.allowOnline')}
        </button>
      </div>
    {:else if outcome.kind === 'not-found'}
      <p role="status">
        {outcome.checkedOnline ? t('dictionary.notFound') : t('dictionary.notFoundOffline')}
      </p>
    {:else if outcome.kind === 'error'}
      <p role="alert">
        {outcome.reason === 'offline' ? t('dictionary.errorOffline') : t('dictionary.errorFailed')}
      </p>
      <div class="flex justify-end">
        <button
          class="btn preset-tonal-surface min-h-11 min-w-11"
          type="button"
          onclick={() => void run()}
        >
          {t('common.retry')}
        </button>
      </div>
    {:else}
      {@const result = outcome.result}
      {#each result.meanings as meaning, index (index)}
        <section class="grid min-w-0 gap-1">
          {#if meaning.partOfSpeech}
            <h3 class="text-xs font-semibold tracking-wide text-surface-700-300 uppercase">
              {meaning.partOfSpeech}
            </h3>
          {/if}
          <ol class="dictionary-senses grid min-w-0 gap-1.5 ps-5">
            {#each meaning.senses as sense, senseIndex (senseIndex)}
              <li class="min-w-0 [overflow-wrap:anywhere]">
                {sense.definition}
                {#if sense.example}
                  <span class="block text-surface-700-300 italic">“{sense.example}”</span>
                {/if}
              </li>
            {/each}
          </ol>
        </section>
      {/each}
      <p class="text-xs text-surface-700-300 [overflow-wrap:anywhere]">
        {result.source === 'online'
          ? t('dictionary.sourceOnline', {
              attribution: result.attribution,
              license: result.license,
            })
          : t('dictionary.sourceOffline', {
              attribution: result.attribution,
              license: result.license,
            })}
      </p>
    {/if}
  </div>
</DialogShell>

<style>
  .dictionary-senses {
    list-style: decimal;
  }
</style>
