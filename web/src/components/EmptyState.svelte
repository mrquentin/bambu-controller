<!--
  Empty list placeholder, centred in its card: an icon, a title, one line of
  text and an optional action. Put it inside a .card, or pass `card` to make
  it its own card.

    <EmptyState icon="bell" title={t('channels.none')} text={t('channels.noneHint')}>
      {#snippet action()}<button class="primary" onclick={add}>{t('channels.add')}</button>{/snippet}
    </EmptyState>
-->
<script lang="ts">
  import type { Snippet } from 'svelte';
  import Icon, { type IconName } from './Icon.svelte';

  type Props = {
    icon?: IconName;
    title: string;
    text?: string;
    action?: Snippet;
    /** Draw the card border/background around it. */
    card?: boolean;
    /** Less vertical padding, for small cards. */
    compact?: boolean;
  };

  let { icon, title, text, action, card = false, compact = false }: Props = $props();
</script>

<div class="empty-state" class:card class:compact>
  {#if icon}<span class="icon-wrap"><Icon name={icon} size={24} /></span>{/if}
  <p class="title">{title}</p>
  {#if text}<p class="text muted">{text}</p>{/if}
  {#if action}<div class="action">{@render action()}</div>{/if}
</div>

<style>
  .empty-state {
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    text-align: center;
    gap: 6px;
    padding: 40px 16px;
  }
  .empty-state.compact {
    padding: 20px 12px;
  }
  .icon-wrap {
    display: grid;
    place-items: center;
    width: 48px;
    height: 48px;
    margin-bottom: 6px;
    border-radius: 50%;
    background: var(--card-2);
    color: var(--muted);
  }
  .title {
    margin: 0;
    font-weight: 600;
  }
  .text {
    margin: 0;
    max-width: 46ch;
    font-size: 0.9rem;
  }
  .action {
    display: flex;
    flex-wrap: wrap;
    justify-content: center;
    gap: 8px;
    margin-top: 10px;
  }
</style>
