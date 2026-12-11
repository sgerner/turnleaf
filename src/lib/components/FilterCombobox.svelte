<script lang="ts">
  import { tick } from 'svelte';
  import { t } from '../i18n/index.svelte';
  import { MAX_FILTER_OPTIONS, normalizeLibrarySearch } from './library-search';

  interface ComboboxOption {
    value: string;
    label: string;
  }

  let {
    id,
    label,
    allLabel,
    options,
    value,
    maxOptions = MAX_FILTER_OPTIONS,
    open,
    onOpenChange,
    onChange,
  }: {
    id: string;
    label: string;
    allLabel: string;
    options: readonly string[];
    value: string;
    maxOptions?: number;
    open?: boolean;
    onOpenChange?: (open: boolean) => void;
    onChange: (next: string) => void;
  } = $props();

  let wrapperElement = $state<HTMLDivElement | null>(null);
  let inputElement = $state<HTMLInputElement | null>(null);
  let clearButtonElement = $state<HTMLButtonElement | null>(null);
  let listboxElement = $state<HTMLDivElement | null>(null);
  let uncontrolledOpen = $state(false);
  let hasTyped = $state(false);
  let draftQuery = $state('');
  let activeIndex = $state(-1);
  let announcement = $state('');
  let popupPlacement = $state<'bottom' | 'top'>('bottom');
  let popupMaxHeight = $state<number | null>(null);

  const isOpen = $derived(open ?? uncontrolledOpen);
  const listboxId = $derived(`${id}-listbox`);
  const optionCap = $derived(Math.max(1, Math.floor(maxOptions)));
  const queryTerms = $derived(
    hasTyped ? normalizeLibrarySearch(draftQuery).split(' ').filter(Boolean) : [],
  );

  const normalizedOptions = $derived(
    options.map((option) => ({
      option,
      normalized: normalizeLibrarySearch(option),
    })),
  );

  const optionMatches = $derived.by<{ items: ComboboxOption[]; total: number }>(() => {
    if (!isOpen) return { items: [], total: options.length };

    if (!hasTyped || queryTerms.length === 0) {
      const bounded: ComboboxOption[] = [{ value: '', label: allLabel }];
      if (bounded.length >= optionCap) return { items: bounded, total: options.length };

      const initialSliceEnd = optionCap - 1;
      const valueInInitialSlice =
        !value || options.slice(0, initialSliceEnd).some((item) => item === value);

      if (!valueInInitialSlice) {
        bounded.push({ value, label: value });
      }
      for (const option of options) {
        if (bounded.length >= optionCap) break;
        if (!valueInInitialSlice && option === value) continue;
        bounded.push({ value: option, label: option });
      }
      return { items: bounded, total: options.length };
    }

    const matches: ComboboxOption[] = [];
    let total = 0;
    for (const entry of normalizedOptions) {
      if (queryTerms.every((term) => entry.normalized.includes(term))) {
        total += 1;
        if (matches.length < optionCap) {
          matches.push({ value: entry.option, label: entry.option });
        }
      }
    }
    return { items: matches, total };
  });

  const visibleOptions = $derived(optionMatches.items);
  const totalMatchingOptions = $derived(optionMatches.total);
  const listboxExpanded = $derived(isOpen && visibleOptions.length > 0);
  const isTruncated = $derived(listboxExpanded && totalMatchingOptions > optionCap);
  const truncationMessage = $derived(
    isTruncated
      ? t('library.filterMatchesTruncated', {
          shown: visibleOptions.length,
          total: totalMatchingOptions,
        })
      : '',
  );

  const displayValue = $derived(isOpen && hasTyped ? draftQuery : value);
  const canClear = $derived(Boolean(value) || (isOpen && hasTyped && draftQuery.length > 0));
  const activeOptionId = $derived(
    listboxExpanded && activeIndex >= 0 && activeIndex < visibleOptions.length
      ? `${listboxId}-option-${activeIndex}`
      : undefined,
  );
  const liveStatusText = $derived.by(() => {
    if (isOpen && hasTyped && queryTerms.length > 0) {
      if (visibleOptions.length === 0) return t('library.filterNoMatches');
      if (isTruncated) return truncationMessage;
      return t('library.filterMatchesShown', { shown: visibleOptions.length });
    }
    if (isOpen && isTruncated) {
      return truncationMessage;
    }
    return announcement;
  });

  $effect(() => {
    if (!isOpen) {
      hasTyped = false;
      draftQuery = '';
    }
  });

  $effect(() => {
    void value;
    hasTyped = false;
    draftQuery = '';
  });

  $effect(() => {
    if (!isOpen || typeof document === 'undefined') return;
    const handlePointerDown = (event: Event): void => {
      if (
        wrapperElement &&
        event.target instanceof Node &&
        !wrapperElement.contains(event.target)
      ) {
        closeListbox();
      }
    };
    document.addEventListener('pointerdown', handlePointerDown, true);
    return () => {
      document.removeEventListener('pointerdown', handlePointerDown, true);
    };
  });

  $effect(() => {
    if (!isOpen || typeof window === 'undefined') {
      popupPlacement = 'bottom';
      popupMaxHeight = null;
      return;
    }
    updatePopupLayout({ allowStageScroll: true });
    void tick().then(() => {
      if (isOpen) updatePopupLayout({ allowStageScroll: true });
    });
    const stage = wrapperElement?.closest<HTMLElement>('.app-stage') ?? null;
    const visualViewport = window.visualViewport ?? null;
    const handleViewportResize = (): void => {
      updatePopupLayout({ allowStageScroll: true });
    };
    const handleViewportScroll = (): void => {
      updatePopupLayout({ allowStageScroll: false });
    };
    window.addEventListener('resize', handleViewportResize, { passive: true });
    visualViewport?.addEventListener('resize', handleViewportResize, { passive: true });
    visualViewport?.addEventListener('scroll', handleViewportScroll, { passive: true });
    stage?.addEventListener('scroll', handleViewportScroll, { passive: true });
    return () => {
      window.removeEventListener('resize', handleViewportResize);
      visualViewport?.removeEventListener('resize', handleViewportResize);
      visualViewport?.removeEventListener('scroll', handleViewportScroll);
      stage?.removeEventListener('scroll', handleViewportScroll);
    };
  });

  function readRootFontPx(): number {
    if (typeof document === 'undefined' || typeof getComputedStyle !== 'function') return 16;
    const parsed = Number.parseFloat(getComputedStyle(document.documentElement).fontSize);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : 16;
  }

  function updatePopupLayout(options: { allowStageScroll?: boolean } = {}): void {
    if (!inputElement || typeof window === 'undefined') {
      popupPlacement = 'bottom';
      popupMaxHeight = null;
      return;
    }
    const allowStageScroll = options.allowStageScroll ?? false;
    const vv = window.visualViewport ?? null;
    const viewportTop = vv ? vv.offsetTop : 0;
    const viewportBottom = vv ? vv.offsetTop + vv.height : window.innerHeight;
    const stage = wrapperElement?.closest<HTMLElement>('.app-stage') ?? null;

    const measureBounds = () => {
      const inputRect = inputElement!.getBoundingClientRect();
      const stageRect = stage?.getBoundingClientRect();
      const hasStageBounds = Boolean(stageRect && stageRect.height > 0);
      const boundTop = hasStageBounds ? Math.max(viewportTop, stageRect!.top) : viewportTop;
      const boundBottom = hasStageBounds
        ? Math.min(viewportBottom, stageRect!.bottom)
        : viewportBottom;
      return { inputRect, boundTop, boundBottom };
    };

    let { inputRect, boundTop, boundBottom } = measureBounds();

    if (
      boundBottom <= boundTop ||
      (inputRect.height === 0 && inputRect.top === 0 && inputRect.bottom === 0)
    ) {
      popupPlacement = 'bottom';
      popupMaxHeight = null;
      return;
    }

    const gapPx = 8;
    const rootFontPx = readRootFontPx();
    const preferredMaxPx = Math.round(rootFontPx * 13);
    const availableStageHeight = Math.max(0, boundBottom - boundTop);
    const maxStagePopupPx = Math.max(0, availableStageHeight - inputRect.height - gapPx);
    const minPopupPx = Math.floor(
      Math.min(preferredMaxPx, Math.round(rootFontPx * 6), maxStagePopupPx),
    );

    let spaceBelow = Math.max(0, boundBottom - inputRect.bottom - gapPx);
    let spaceAbove = Math.max(0, inputRect.top - boundTop - gapPx);

    if (allowStageScroll && stage) {
      const maxScrollTop = Math.max(0, stage.scrollHeight - stage.clientHeight);
      const inputClipped = inputRect.top < boundTop || inputRect.bottom > boundBottom;
      if (maxScrollTop > 0 && (inputClipped || Math.max(spaceBelow, spaceAbove) < minPopupPx)) {
        const targetSpace = Math.min(preferredMaxPx, maxStagePopupPx);
        let nextScrollTop = stage.scrollTop;

        if (inputRect.top < boundTop + gapPx) {
          const revealUpDelta = Math.min(stage.scrollTop, boundTop + gapPx - inputRect.top);
          nextScrollTop = stage.scrollTop - revealUpDelta;
        } else if (inputRect.bottom > boundBottom - gapPx) {
          const revealDownDelta = Math.min(
            maxScrollTop - stage.scrollTop,
            inputRect.bottom - (boundBottom - gapPx),
          );
          nextScrollTop = stage.scrollTop + revealDownDelta;
        } else {
          const downDelta = Math.min(
            Math.max(0, targetSpace - spaceBelow),
            Math.max(0, inputRect.top - (boundTop + gapPx)),
            Math.max(0, maxScrollTop - stage.scrollTop),
          );
          const upDelta = Math.min(
            Math.max(0, targetSpace - spaceAbove),
            Math.max(0, boundBottom - gapPx - inputRect.bottom),
            Math.max(0, stage.scrollTop),
          );
          const spaceBelowAfterDown = spaceBelow + downDelta;
          const spaceAboveAfterUp = spaceAbove + upDelta;
          if (
            downDelta > 0 &&
            (spaceBelowAfterDown >= minPopupPx || spaceBelowAfterDown >= spaceAboveAfterUp)
          ) {
            nextScrollTop = stage.scrollTop + downDelta;
          } else if (upDelta > 0) {
            nextScrollTop = stage.scrollTop - upDelta;
          }
        }

        const clampedScrollTop = Math.max(0, Math.min(maxScrollTop, Math.round(nextScrollTop)));
        if (clampedScrollTop !== stage.scrollTop) {
          stage.scrollTop = clampedScrollTop;
          ({ inputRect, boundTop, boundBottom } = measureBounds());
          spaceBelow = Math.max(0, boundBottom - inputRect.bottom - gapPx);
          spaceAbove = Math.max(0, inputRect.top - boundTop - gapPx);
        }
      }
    }

    if (spaceBelow < preferredMaxPx && spaceAbove > spaceBelow) {
      popupPlacement = 'top';
      popupMaxHeight = Math.floor(Math.min(preferredMaxPx, spaceAbove));
    } else {
      popupPlacement = 'bottom';
      popupMaxHeight = Math.floor(Math.min(preferredMaxPx, spaceBelow));
    }
  }

  function setOpenState(nextOpen: boolean): void {
    uncontrolledOpen = nextOpen;
    onOpenChange?.(nextOpen);
  }

  function selectedOptionIndex(items: readonly ComboboxOption[]): number {
    const idx = items.findIndex((item) => item.value === value);
    return idx >= 0 ? idx : items.length > 0 ? 0 : -1;
  }

  function scrollActiveOptionIntoView(index: number): void {
    void tick().then(() => {
      const list = listboxElement;
      if (!list) return;
      const optionEl = list.querySelector<HTMLElement>(`#${listboxId}-option-${index}`);
      if (!optionEl) return;
      let optionTop: number;
      let optionBottom: number;
      let viewHeight = list.clientHeight;
      if (optionEl.offsetHeight > 0 || optionEl.offsetTop > 0) {
        optionTop = optionEl.offsetTop;
        optionBottom = optionTop + optionEl.offsetHeight;
      } else {
        const listRect = list.getBoundingClientRect();
        const optionRect = optionEl.getBoundingClientRect();
        if (optionRect.height <= 0 || listRect.height <= 0) return;
        optionTop = optionRect.top - listRect.top + list.scrollTop;
        optionBottom = optionTop + optionRect.height;
        if (viewHeight <= 0) viewHeight = listRect.height;
      }
      if (viewHeight <= 0) return;
      if (optionTop < list.scrollTop) {
        list.scrollTop = optionTop;
      } else if (optionBottom > list.scrollTop + viewHeight) {
        list.scrollTop = optionBottom - viewHeight;
      }
    });
  }

  function openListbox(preferredIndex?: number): void {
    if (!isOpen) {
      hasTyped = false;
      draftQuery = '';
      setOpenState(true);
    }
    const items = visibleOptions;
    const nextIndex =
      preferredIndex !== undefined
        ? Math.max(-1, Math.min(items.length - 1, preferredIndex))
        : hasTyped && queryTerms.length > 0
          ? items.length > 0
            ? 0
            : -1
          : selectedOptionIndex(items);
    activeIndex = nextIndex;
    if (nextIndex >= 0) scrollActiveOptionIntoView(nextIndex);
  }

  function closeListbox(): void {
    const wasOpen = isOpen;
    hasTyped = false;
    draftQuery = '';
    activeIndex = -1;
    uncontrolledOpen = false;
    if (wasOpen) {
      onOpenChange?.(false);
    }
  }

  function selectOption(option: ComboboxOption): void {
    const nextValue = option.value;
    closeListbox();
    announcement = t('library.filterSelectedAnnouncement', {
      label,
      value: option.label,
    });
    if (nextValue !== value) {
      onChange(nextValue);
    }
    inputElement?.focus({ preventScroll: true });
  }

  function clearSelection(): void {
    const hadValue = Boolean(value);
    closeListbox();
    announcement = t('library.filterSelectedAnnouncement', {
      label,
      value: allLabel,
    });
    if (hadValue) {
      onChange('');
    }
    inputElement?.focus({ preventScroll: true });
  }

  function handleClick(): void {
    if (!isOpen) openListbox();
  }

  function handleInput(event: Event): void {
    const nextText = (event.currentTarget as HTMLInputElement).value;
    draftQuery = nextText;
    hasTyped = true;
    if (!isOpen) setOpenState(true);
    activeIndex = visibleOptions.length > 0 ? 0 : -1;
  }

  function handleKeydown(event: KeyboardEvent): void {
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      if (!isOpen) {
        openListbox();
        return;
      }
      if (visibleOptions.length === 0) return;
      const next = activeIndex < visibleOptions.length - 1 ? activeIndex + 1 : 0;
      activeIndex = next;
      scrollActiveOptionIntoView(next);
      return;
    }

    if (event.key === 'ArrowUp') {
      event.preventDefault();
      if (!isOpen) {
        openListbox(Math.max(0, options.length > 0 ? Math.min(optionCap - 1, options.length) : 0));
        return;
      }
      if (visibleOptions.length === 0) return;
      const next = activeIndex > 0 ? activeIndex - 1 : visibleOptions.length - 1;
      activeIndex = next;
      scrollActiveOptionIntoView(next);
      return;
    }

    if (event.key === 'Home' && isOpen && visibleOptions.length > 0) {
      event.preventDefault();
      activeIndex = 0;
      scrollActiveOptionIntoView(0);
      return;
    }

    if (event.key === 'End' && isOpen && visibleOptions.length > 0) {
      event.preventDefault();
      const last = visibleOptions.length - 1;
      activeIndex = last;
      scrollActiveOptionIntoView(last);
      return;
    }

    if (event.key === 'Enter' && isOpen) {
      event.preventDefault();
      const chosen =
        (activeIndex >= 0 ? visibleOptions[activeIndex] : undefined) ?? visibleOptions[0];
      if (chosen) {
        selectOption(chosen);
      } else {
        closeListbox();
      }
      return;
    }

    if (event.key === 'Escape' && isOpen) {
      event.preventDefault();
      event.stopPropagation();
      closeListbox();
    }
  }

  function handleWrapperKeydown(event: KeyboardEvent): void {
    if (event.key === 'Escape' && isOpen) {
      event.preventDefault();
      event.stopPropagation();
      closeListbox();
      inputElement?.focus({ preventScroll: true });
    }
  }

  function handleFocusOut(event: FocusEvent): void {
    const nextTarget = event.relatedTarget;
    if (
      nextTarget instanceof Node &&
      (nextTarget === inputElement ||
        nextTarget === clearButtonElement ||
        clearButtonElement?.contains(nextTarget) ||
        listboxElement?.contains(nextTarget))
    ) {
      return;
    }
    closeListbox();
  }
</script>

<!-- svelte-ignore a11y_no_static_element_interactions -->
<div
  bind:this={wrapperElement}
  class="label relative {isOpen ? 'z-40' : 'z-0'}"
  data-total-options={options.length}
  onfocusout={handleFocusOut}
  onkeydown={handleWrapperKeydown}
>
  <label class="label-text" for={id}>{label}</label>
  <div class="relative mt-1">
    <input
      bind:this={inputElement}
      {id}
      class="input preset-tonal-surface min-h-11 w-full pr-12 text-sm"
      type="text"
      role="combobox"
      autocomplete="off"
      spellcheck="false"
      placeholder={allLabel}
      value={displayValue}
      aria-autocomplete="list"
      aria-expanded={listboxExpanded}
      aria-controls={listboxExpanded ? listboxId : undefined}
      aria-activedescendant={activeOptionId}
      onclick={handleClick}
      oninput={handleInput}
      onkeydown={handleKeydown}
    />
    {#if canClear}
      <button
        bind:this={clearButtonElement}
        type="button"
        class="btn btn-sm absolute right-0 top-1/2 h-11 w-11 -translate-y-1/2 rounded-l-none !p-0 text-surface-800-200 hover:preset-tonal-surface"
        aria-label={t('library.clearFilterValue', { label })}
        title={t('library.clearFilterValue', { label })}
        onpointerdown={(event) => event.preventDefault()}
        onclick={clearSelection}
      >
        <svg aria-hidden="true" viewBox="0 0 24 24" class="h-4 w-4">
          <path
            fill="currentColor"
            d="M19 6.41 17.59 5 12 10.59 6.41 5 5 6.41 10.59 12 5 17.59 6.41 19 12 13.41 17.59 19 19 17.59 13.41 12z"
          />
        </svg>
      </button>
    {:else}
      <button
        type="button"
        tabindex="-1"
        aria-hidden="true"
        class="btn btn-sm pointer-events-auto absolute right-0 top-1/2 h-11 w-11 -translate-y-1/2 rounded-l-none !p-0 text-surface-700-300"
        onpointerdown={(event) => event.preventDefault()}
        onclick={() => {
          if (isOpen) {
            closeListbox();
          } else {
            openListbox();
            inputElement?.focus({ preventScroll: true });
          }
        }}
      >
        <svg aria-hidden="true" viewBox="0 0 24 24" class="h-4 w-4">
          <path fill="currentColor" d="M7 10l5 5 5-5z" />
        </svg>
      </button>
    {/if}

    <div
      hidden={!listboxExpanded}
      data-combobox-popup
      data-placement={popupPlacement}
      style:max-height={popupMaxHeight !== null ? `${popupMaxHeight}px` : undefined}
      class="preset-filled-surface-50-950 absolute inset-x-0 z-30 flex flex-col overflow-x-hidden overflow-y-auto rounded-xl border border-surface-300-700 shadow-xl {popupPlacement ===
      'top'
        ? 'bottom-full mb-1'
        : 'top-full mt-1'}"
    >
      <div
        bind:this={listboxElement}
        id={listboxId}
        role="listbox"
        aria-label={label}
        hidden={!listboxExpanded}
        class="relative min-h-11 flex-1 overflow-y-auto p-1 {popupMaxHeight === null
          ? 'max-h-52'
          : ''}"
      >
        {#if listboxExpanded}
          {#each visibleOptions as option, optionIndex (option.value || '__all__')}
            {@const isSelected = option.value === value}
            {@const isActive = optionIndex === activeIndex}
            <div
              id="{listboxId}-option-{optionIndex}"
              role="option"
              tabindex="-1"
              aria-selected={isSelected}
              class="flex min-h-11 cursor-pointer items-center justify-between gap-2 rounded-lg px-3 py-2 text-sm {isActive
                ? 'preset-filled-primary-700-300'
                : isSelected
                  ? 'preset-tonal-primary font-medium'
                  : 'hover:preset-tonal-surface'}"
              onpointerdown={(event) => event.preventDefault()}
              onmouseenter={() => (activeIndex = optionIndex)}
              onclick={() => selectOption(option)}
              onkeydown={(event) => {
                if (event.key === 'Enter' || event.key === ' ') {
                  event.preventDefault();
                  selectOption(option);
                }
              }}
            >
              <span class="min-w-0 flex-1 break-words">{option.label}</span>
              {#if isSelected}
                <svg aria-hidden="true" viewBox="0 0 24 24" class="h-4 w-4 shrink-0">
                  <path fill="currentColor" d="M9 16.17 4.83 12l-1.42 1.41L9 19 21 7l-1.41-1.41z" />
                </svg>
              {/if}
            </div>
          {/each}
        {/if}
      </div>
      {#if listboxExpanded && isTruncated}
        <div
          data-combobox-footer
          class="shrink-0 border-t border-surface-300-700 bg-surface-100-900 px-3 py-2 text-xs text-surface-700-300"
        >
          {truncationMessage}
        </div>
      {/if}
    </div>

    {#if isOpen && visibleOptions.length === 0}
      <p
        data-combobox-empty
        data-placement={popupPlacement}
        style:max-height={popupMaxHeight !== null ? `${popupMaxHeight}px` : undefined}
        class="preset-filled-surface-50-950 absolute inset-x-0 z-30 overflow-y-auto rounded-xl border border-surface-300-700 px-4 py-3.5 text-sm text-surface-700-300 shadow-xl {popupMaxHeight ===
        null
          ? 'max-h-52'
          : ''} {popupPlacement === 'top' ? 'bottom-full mb-1' : 'top-full mt-1'}"
      >
        {t('library.filterNoMatches')}
      </p>
    {/if}
  </div>

  <span class="sr-only" role="status" aria-live="polite">{liveStatusText}</span>
</div>
