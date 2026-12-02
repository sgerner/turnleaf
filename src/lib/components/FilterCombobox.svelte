<script lang="ts">
  import { tick } from 'svelte';
  import { t } from '../i18n/index.svelte';

  const MAX_MATCHING_OPTIONS = 44;

  let {
    id,
    label,
    value,
    allLabel,
    placeholder,
    clearLabel,
    options,
    open,
    onOpenChange,
    onSelect,
  }: {
    id: string;
    label: string;
    value: string;
    allLabel: string;
    placeholder: string;
    clearLabel: string;
    options: readonly string[];
    open: boolean;
    onOpenChange: (open: boolean) => void;
    onSelect: (value: string) => void;
  } = $props();

  type ComboboxOption = {
    value: string;
    label: string;
  };

  let containerEl = $state<HTMLDivElement | null>(null);
  let inputEl = $state<HTMLInputElement | null>(null);
  let listboxEl = $state<HTMLUListElement | null>(null);
  let typedQuery = $state<string | null>(null);
  let activeIndex = $state(0);
  let suppressFocusOpen = false;

  const listboxId = $derived(`${id}-listbox`);
  const displayValue = $derived(typedQuery ?? value);

  function normalizeSearch(input: string): string {
    return input.normalize('NFKD').toLowerCase().replace(/\p{M}/gu, '').replace(/['’]/g, '').trim();
  }

  const normalizedOptions = $derived(
    options.map((option) => ({ option, normalized: normalizeSearch(option) })),
  );

  const matchResult = $derived.by(() => {
    if (typedQuery === null || normalizeSearch(typedQuery) === '') {
      const items: ComboboxOption[] = [{ value: '', label: allLabel }];
      if (value && options.includes(value)) {
        items.push({ value, label: value });
      }
      for (const option of options) {
        if (items.length >= MAX_MATCHING_OPTIONS + 1) break;
        if (option === value) continue;
        items.push({ value: option, label: option });
      }
      return {
        renderedOptions: items,
        shownMatches: Math.max(0, items.length - 1),
        totalMatches: options.length,
        hasQuery: false,
      };
    }

    const normalizedQuery = normalizeSearch(typedQuery);
    const prefixMatches: string[] = [];
    const substringMatches: string[] = [];
    for (const { option, normalized } of normalizedOptions) {
      if (normalized.startsWith(normalizedQuery)) {
        prefixMatches.push(option);
      } else if (normalized.includes(normalizedQuery)) {
        substringMatches.push(option);
      }
    }
    const combined = [...prefixMatches, ...substringMatches];
    const slice = combined.slice(0, MAX_MATCHING_OPTIONS);
    const items: ComboboxOption[] = [];
    if (normalizeSearch(allLabel).includes(normalizedQuery)) {
      items.push({ value: '', label: allLabel });
    }
    for (const option of slice) {
      if (items.length >= MAX_MATCHING_OPTIONS + 1) break;
      items.push({ value: option, label: option });
    }
    return {
      renderedOptions: items,
      shownMatches: slice.length,
      totalMatches: combined.length,
      hasQuery: true,
    };
  });

  const effectiveActiveIndex = $derived(
    matchResult.renderedOptions.length === 0
      ? -1
      : Math.min(Math.max(0, activeIndex), matchResult.renderedOptions.length - 1),
  );

  const activeOptionId = $derived(
    open && effectiveActiveIndex >= 0 ? `${id}-option-${effectiveActiveIndex}` : undefined,
  );

  $effect(() => {
    if (!open || typeof document === 'undefined') return;
    const handlePointerDown = (event: Event): void => {
      if (containerEl && event.target instanceof Node && !containerEl.contains(event.target)) {
        closeListbox();
      }
    };
    document.addEventListener('pointerdown', handlePointerDown, true);
    return () => {
      document.removeEventListener('pointerdown', handlePointerDown, true);
    };
  });

  function openListbox(): void {
    typedQuery = null;
    const selectedIdx = matchResult.renderedOptions.findIndex((item) => item.value === value);
    activeIndex = selectedIdx >= 0 ? selectedIdx : 0;
    if (!open) onOpenChange(true);
  }

  function closeListbox(): void {
    typedQuery = null;
    if (open) onOpenChange(false);
  }

  function scrollActiveIntoView(): void {
    void tick().then(() => {
      const activeEl = listboxEl?.querySelector<HTMLElement>(
        `#${CSS.escape(`${id}-option-${effectiveActiveIndex}`)}`,
      );
      activeEl?.scrollIntoView?.({ block: 'nearest' });
    });
  }

  function selectOption(nextValue: string): void {
    typedQuery = null;
    onSelect(nextValue);
    onOpenChange(false);
    suppressFocusOpen = true;
    inputEl?.focus();
    suppressFocusOpen = false;
  }

  function clearSelection(): void {
    typedQuery = null;
    if (value !== '') onSelect('');
    onOpenChange(false);
    suppressFocusOpen = true;
    inputEl?.focus();
    suppressFocusOpen = false;
  }

  function handleFocus(): void {
    if (suppressFocusOpen) return;
    openListbox();
  }

  function handleFocusOut(event: FocusEvent): void {
    const nextTarget = event.relatedTarget;
    if (containerEl && nextTarget instanceof Node && containerEl.contains(nextTarget)) {
      return;
    }
    closeListbox();
  }

  function handleInput(event: Event): void {
    const nextText = (event.currentTarget as HTMLInputElement).value;
    typedQuery = nextText;
    activeIndex = 0;
    if (!open) onOpenChange(true);
  }

  function handleKeydown(event: KeyboardEvent): void {
    const count = matchResult.renderedOptions.length;
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      if (!open) {
        openListbox();
      } else if (count > 0) {
        activeIndex = (effectiveActiveIndex + 1) % count;
        scrollActiveIntoView();
      }
      return;
    }
    if (event.key === 'ArrowUp') {
      event.preventDefault();
      if (!open) {
        openListbox();
      } else if (count > 0) {
        activeIndex = (effectiveActiveIndex - 1 + count) % count;
        scrollActiveIntoView();
      }
      return;
    }
    if (event.key === 'Home' && open && count > 0) {
      event.preventDefault();
      activeIndex = 0;
      scrollActiveIntoView();
      return;
    }
    if (event.key === 'End' && open && count > 0) {
      event.preventDefault();
      activeIndex = count - 1;
      scrollActiveIntoView();
      return;
    }
    if (event.key === 'Enter' && open) {
      event.preventDefault();
      const chosen = matchResult.renderedOptions[effectiveActiveIndex];
      if (chosen) selectOption(chosen.value);
      return;
    }
    if (event.key === 'Escape' && open) {
      event.preventDefault();
      event.stopPropagation();
      closeListbox();
    }
  }
</script>

<div bind:this={containerEl} class="label relative" onfocusout={handleFocusOut}>
  <label class="label-text" for={id}>{label}</label>
  <div class="flex items-center gap-1">
    <input
      bind:this={inputEl}
      {id}
      class="input preset-tonal-surface min-h-11 h-11 min-w-0 flex-1 text-sm"
      type="text"
      role="combobox"
      autocomplete="off"
      spellcheck="false"
      aria-autocomplete="list"
      aria-expanded={open}
      aria-controls={listboxId}
      aria-activedescendant={activeOptionId}
      placeholder={value ? value : placeholder}
      value={displayValue}
      onfocus={handleFocus}
      onclick={() => {
        if (!open) openListbox();
      }}
      oninput={handleInput}
      onkeydown={handleKeydown}
    />
    {#if value || typedQuery}
      <button
        class="btn btn-sm preset-tonal-surface h-11 w-11 shrink-0 !p-0"
        type="button"
        aria-label={clearLabel}
        title={clearLabel}
        onclick={clearSelection}
      >
        <svg aria-hidden="true" viewBox="0 0 24 24" class="h-4 w-4">
          <path
            fill="currentColor"
            d="M19 6.41 17.59 5 12 10.59 6.41 5 5 6.41 10.59 12 5 17.59 6.41 19 12 13.41 17.59 19 19 17.59 13.41 12z"
          />
        </svg>
      </button>
    {/if}
  </div>

  {#if open}
    <div
      class="card preset-filled-surface-50-950 absolute left-0 right-0 top-full z-30 mt-1 max-h-72 overflow-y-auto border border-[var(--control-border)] p-1 shadow-xl"
    >
      <ul
        bind:this={listboxEl}
        id={listboxId}
        role="listbox"
        aria-label={label}
        class="grid gap-0.5"
      >
        {#each matchResult.renderedOptions as option, index (`${option.value || '__all__'}:${index}`)}
          <li
            id={`${id}-option-${index}`}
            role="option"
            tabindex="-1"
            aria-selected={value === option.value}
            class="flex min-h-11 cursor-pointer items-center justify-between gap-2 rounded-lg px-3 py-2 text-sm break-words {index ===
            effectiveActiveIndex
              ? 'preset-filled-primary-700-300'
              : value === option.value
                ? 'preset-tonal-primary'
                : 'hover:preset-tonal-surface'}"
            onmousedown={(event) => event.preventDefault()}
            onmouseenter={() => {
              activeIndex = index;
            }}
            onclick={() => selectOption(option.value)}
            onkeydown={(event) => {
              if (event.key === 'Enter' || event.key === ' ') {
                event.preventDefault();
                selectOption(option.value);
              }
            }}
          >
            <span class="min-w-0 flex-1 break-words">{option.label}</span>
            {#if value === option.value}
              <svg aria-hidden="true" viewBox="0 0 24 24" class="h-4 w-4 shrink-0">
                <path fill="currentColor" d="M9 16.17 4.83 12l-1.42 1.41L9 19l12-12-1.41-1.41z" />
              </svg>
            {/if}
          </li>
        {/each}
      </ul>
      {#if matchResult.hasQuery && matchResult.totalMatches === 0}
        <p class="px-3 py-2 text-sm text-surface-700-300" role="status">
          {t('library.comboboxNoMatches')}
        </p>
      {:else if matchResult.totalMatches > matchResult.shownMatches}
        <p class="px-3 py-2 text-xs text-surface-700-300" aria-live="polite">
          {t('library.comboboxShowingTop', {
            shown: matchResult.shownMatches,
            total: matchResult.totalMatches,
          })}
        </p>
      {/if}
    </div>
  {/if}
</div>
