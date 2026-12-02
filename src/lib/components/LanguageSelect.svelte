<script lang="ts">
  import {
    getLocalePreference,
    normalizeLocalePreference,
    SUPPORTED_LOCALES,
    t,
    type LocalePreference,
  } from '../i18n/index.svelte';

  let {
    id,
    value,
    variant = 'settings',
    disabled = false,
    onchange,
  }: {
    id: string;
    value?: LocalePreference | undefined;
    variant?: 'onboarding' | 'settings' | undefined;
    disabled?: boolean | undefined;
    onchange?: ((preference: LocalePreference, select: HTMLSelectElement) => void) | undefined;
  } = $props();

  const descriptionId = $derived(`${id}-description`);

  function handleChange(event: Event): void {
    const select = event.currentTarget as HTMLSelectElement;
    const next = normalizeLocalePreference(select.value);
    onchange?.(next, select);
  }
</script>

<div class="label">
  <label
    for={id}
    class={variant === 'settings'
      ? 'text-xs uppercase tracking-wider text-surface-700-300'
      : 'label-text'}
  >
    {t('settings.languageTitle')}
  </label>
  <p
    id={descriptionId}
    class={variant === 'settings'
      ? 'mt-1 text-sm text-surface-700-300'
      : 'label-text text-xs text-surface-800-200'}
  >
    {t('settings.languageDescription')}
  </p>
  <select
    {id}
    data-language-select
    aria-describedby={descriptionId}
    class={variant === 'settings' ? 'select preset-tonal-surface mt-2' : 'select mt-1'}
    value={value ?? getLocalePreference()}
    {disabled}
    onchange={handleChange}
  >
    <option value="system">{t('settings.languageSystemDefault')}</option>
    {#each SUPPORTED_LOCALES as option (option.code)}
      <option value={option.code} lang={option.code}>{option.nativeName}</option>
    {/each}
  </select>
</div>
