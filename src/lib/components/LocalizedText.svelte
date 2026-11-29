<script lang="ts">
  import type { TranslatedText } from '../i18n/index.svelte';

  let {
    segments,
  }: {
    segments: readonly TranslatedText[];
  } = $props();
</script>

{#each segments as segment, index (index)}{#if segment.lang}<span lang={segment.lang}>
      {segment.text}
    </span>{:else}{segment.text}{/if}{/each}
