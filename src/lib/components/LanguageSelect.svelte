<script lang="ts">
  import { getLocalePreference, SUPPORTED_LOCALES, t } from '../i18n/index.svelte';

  let { id, onchange }: { id: string; onchange: (event: Event) => void } = $props();
</script>

<div class="label min-w-0">
  <label
    for={id}
    class="break-words text-xs uppercase tracking-wider text-surface-700-300 [overflow-wrap:anywhere]"
  >
    {t('settings.languageTitle')}
  </label>
  <p
    id={`${id}-description`}
    class="mt-1 break-words text-sm text-surface-700-300 [overflow-wrap:anywhere]"
  >
    {t('settings.languageDescription')}
  </p>
  <select
    {id}
    data-language-select
    aria-describedby={`${id}-description`}
    class="select preset-tonal-surface mt-2 min-w-0 w-full"
    value={getLocalePreference()}
    {onchange}
  >
    <option value="system">{t('settings.languageSystemDefault')}</option>
    {#each SUPPORTED_LOCALES as option (option.code)}
      <option value={option.code} lang={option.code}>{option.nativeName}</option>
    {/each}
  </select>
</div>
