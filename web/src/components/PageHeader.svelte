<!--
  Page title row: optional breadcrumb, the title, an optional subtitle or
  description, and actions on the right (they wrap under the title on phones).
  Breadcrumbs list the ancestors only; the title is the current page.

    <PageHeader title={t('history.title')} />
    <PageHeader title={printer.name} subtitle="X1C · 192.168.1.20" crumbs={[{ label: t('nav.printers'), href: '#/' }]}>
      {#snippet actions()}<a class="btn primary" href="#/add">…</a>{/snippet}
    </PageHeader>
-->
<script lang="ts">
  import type { Snippet } from 'svelte';
  import { t } from '../lib/i18n.svelte';
  import Icon from './Icon.svelte';

  type Props = {
    title: string;
    /** One line of muted text under the title. */
    subtitle?: string;
    /** Richer content under the title (rendered after `subtitle`). */
    description?: Snippet;
    /** Shown inline right after the title, e.g. a status badge. */
    badge?: Snippet;
    crumbs?: { label: string; href: string }[];
    actions?: Snippet;
  };

  let { title, subtitle, description, badge, crumbs, actions }: Props = $props();
</script>

<header class="page-header">
  {#if crumbs?.length}
    <nav class="crumbs" aria-label={t('common.breadcrumb')}>
      {#each crumbs as c}
        <a href={c.href}>{c.label}</a><span class="sep" aria-hidden="true"><Icon name="chevron-right" size={14} /></span>
      {/each}
    </nav>
  {/if}
  <div class="bar">
    <div class="titles">
      <div class="title-line">
        <h1>{title}</h1>
        {@render badge?.()}
      </div>
      {#if subtitle}<p class="sub muted">{subtitle}</p>{/if}
      {#if description}<div class="sub muted">{@render description()}</div>{/if}
    </div>
    {#if actions}<div class="actions">{@render actions()}</div>{/if}
  </div>
</header>

<style>
  .page-header {
    display: flex;
    flex-direction: column;
    gap: 2px;
    min-width: 0;
  }
  .crumbs {
    gap: 2px;
    min-height: 24px;
    flex-wrap: wrap;
  }
  .sep {
    display: inline-flex;
    opacity: 0.7;
  }
  .bar {
    display: flex;
    align-items: center;
    justify-content: space-between;
    flex-wrap: wrap;
    gap: 8px 16px;
    min-height: 40px;
  }
  .titles {
    display: flex;
    flex-direction: column;
    gap: 2px;
    min-width: 0;
    flex: 1 1 auto;
  }
  .title-line {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 6px 10px;
    min-width: 0;
  }
  h1 {
    font-size: 1.4rem;
    line-height: 1.25;
    overflow-wrap: anywhere;
  }
  .sub {
    margin: 0;
    font-size: 0.85rem;
  }
  .actions {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 8px;
    margin-left: auto;
  }
  @media (max-width: 700px) {
    h1 {
      font-size: 1.25rem;
    }
    /* Actions go on their own line under the title, left-aligned. */
    .bar {
      flex-direction: column;
      align-items: stretch;
    }
    .actions {
      margin-left: 0;
    }
  }
</style>
