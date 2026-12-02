<script lang="ts">
  import { onDestroy } from 'svelte';
  import { setPreference } from '../database/database';
  import {
    getLocalePreference,
    LOCALE_PREFERENCE_KEY,
    normalizeLocalePreference,
    setLocalePreference,
    SUPPORTED_LOCALES,
    t,
    type LocalePreference,
  } from '../i18n/index.svelte';

  let {
    id,
    showDescription = false,
    disabled = false,
    onChange,
  }: {
    id: string;
    showDescription?: boolean;
    disabled?: boolean;
    onChange?: ((next: LocalePreference) => void) | undefined;
  } = $props();

  let localeSwitchSequence = 0;
  let destroyed = false;

  onDestroy(() => {
    destroyed = true;
  });

  async function handleChange(event: Event): Promise<void> {
    const select = event.currentTarget as HTMLSelectElement;
    const requestId = ++localeSwitchSequence;
    const next = normalizeLocalePreference(select.value);
    const applied = await setLocalePreference(next);
    if (requestId !== localeSwitchSequence || destroyed) return;
    if (!applied) {
      select.value = getLocalePreference();
      return;
    }
    onChange?.(next);
    await setPreference(LOCALE_PREFERENCE_KEY, next);
  }
</script>

<label class="label" for={id}>
  <span
    class={showDescription
      ? 'text-xs uppercase tracking-wider text-surface-700-300'
      : 'label-text text-xs uppercase tracking-wider text-surface-700-300'}
  >
    {t('settings.languageTitle')}
  </span>
  {#if showDescription}
    <p class="mt-1 text-sm text-surface-700-300">
      {t('settings.languageDescription')}
    </p>
  {/if}
  <select
    {id}
    data-language-select
    class="select preset-tonal-surface {showDescription ? 'mt-2' : 'mt-1'}"
    value={getLocalePreference()}
    {disabled}
    onchange={(event) => void handleChange(event)}
  >
    <option value="system">{t('settings.languageSystemDefault')}</option>
    {#each SUPPORTED_LOCALES as option (option.code)}
      <option value={option.code}>{option.nativeName}</option>
    {/each}
  </select>
</label>
