<script lang="ts">
  import type { BookRecord } from '../database/database';
  import { getResolvedLocale, t } from '../i18n/index.svelte';
  import { isBookCompleted } from '../library/reading-status';
  import type { ReadingListNeighbors } from '../library/reading-list-neighbors';

  let {
    groups,
    disabled = false,
    onOpenBook,
    onShowList,
  }: {
    groups: readonly ReadingListNeighbors[];
    disabled?: boolean | undefined;
    onOpenBook: (book: BookRecord) => void;
    onShowList: (listId: number) => void;
  } = $props();

  const numberFormatter = $derived(new Intl.NumberFormat(getResolvedLocale()));
</script>

{#if groups.length > 0}
  <div
    class="mt-4 space-y-4 border-t border-surface-300-700/60 pt-3"
    data-book-actions-reading-lists
  >
    {#each groups as group (group.listId)}
      {@const headingId = `book-actions-reading-list-${group.listId}`}
      <section aria-labelledby={headingId} data-book-actions-reading-list={group.listId}>
        <div class="mb-1.5 flex items-baseline justify-between gap-3">
          <h3
            id={headingId}
            class="min-w-0 flex-1 break-words text-xs font-medium text-surface-700-300"
          >
            {t('bookActions.readingListLabel', { title: group.title })}
          </h3>
          <p class="shrink-0 text-xs tabular-nums text-surface-700-300">
            {t('bookActions.readingListPosition', {
              position: numberFormatter.format(group.currentPosition),
              total: numberFormatter.format(group.total),
            })}
          </p>
        </div>
        <ol class="space-y-1.5" aria-labelledby={headingId}>
          {#each group.entries as entry (entry.book.id)}
            {@const position = numberFormatter.format(entry.position)}
            {@const completed = isBookCompleted(entry.book)}
            <li>
              {#if entry.current}
                <div
                  class="flex min-h-11 items-center gap-3 rounded-md preset-filled-primary-700-300 px-3 py-2 text-left text-sm"
                  aria-current="true"
                  data-book-actions-reading-list-current={entry.book.id}
                >
                  <span aria-hidden="true" class="min-w-6 shrink-0 text-right text-xs tabular-nums">
                    {position}
                  </span>
                  <span class="min-w-0 flex-1 break-words font-medium">
                    {entry.book.title}
                    <span class="sr-only">
                      {t('bookActions.readingListCurrentBook', {
                        position,
                        total: numberFormatter.format(group.total),
                      })}
                    </span>
                  </span>
                  {#if completed}
                    <svg aria-hidden="true" viewBox="0 0 24 24" class="h-4 w-4 shrink-0">
                      <path
                        fill="currentColor"
                        d="M9 16.17 4.83 12l-1.42 1.41L9 19l12-12-1.41-1.41z"
                      />
                    </svg>
                  {/if}
                </div>
              {:else}
                <button
                  type="button"
                  class="btn btn-multiline min-h-11 w-full preset-tonal-surface justify-start gap-3 px-3 py-2 text-left text-sm"
                  data-book-actions-reading-list-book={entry.book.id}
                  aria-label={t(
                    completed
                      ? 'bookActions.readingListOpenCompletedBook'
                      : 'bookActions.readingListOpenBook',
                    {
                      title: entry.book.title,
                      position,
                      total: numberFormatter.format(group.total),
                    },
                  )}
                  {disabled}
                  onclick={() => onOpenBook(entry.book)}
                >
                  <span
                    aria-hidden="true"
                    class="min-w-6 shrink-0 text-right text-xs tabular-nums text-surface-700-300"
                  >
                    {position}
                  </span>
                  <span class="min-w-0 flex-1 break-words">{entry.book.title}</span>
                  {#if completed}
                    <svg
                      aria-hidden="true"
                      viewBox="0 0 24 24"
                      class="h-4 w-4 shrink-0 text-surface-700-300"
                    >
                      <path
                        fill="currentColor"
                        d="M9 16.17 4.83 12l-1.42 1.41L9 19l12-12-1.41-1.41z"
                      />
                    </svg>
                  {/if}
                </button>
              {/if}
            </li>
          {/each}
        </ol>
        <button
          type="button"
          class="btn btn-sm btn-multiline preset-tonal-surface mt-2 min-h-11 justify-start px-3 text-left text-xs sm:text-sm"
          data-book-actions-show-reading-list={group.listId}
          aria-describedby={headingId}
          {disabled}
          onclick={() => onShowList(group.listId)}
        >
          {t('bookActions.showReadingList')}
        </button>
      </section>
    {/each}
  </div>
{/if}
