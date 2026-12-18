<!--
  Clickable folder path: root icon › folder › folder. Every ancestor is a
  button; the last crumb is the folder shown (aria-current).

    <PathCrumbs label={t('files.location')} icon="home" crumbs={[{ label: 'Storage', path: '/' }, { label: 'cache', path: '/cache' }]} onnavigate={load} />
-->
<script lang="ts">
  import Icon, { type IconName } from './Icon.svelte';

  type Props = {
    /** Root first. */
    crumbs: { label: string; path: string }[];
    /** Icon of the root crumb. */
    icon: IconName;
    /** Accessible name of the navigation. */
    label: string;
    disabled?: boolean;
    onnavigate: (path: string) => void;
  };

  let { crumbs, icon, label, disabled = false, onnavigate }: Props = $props();
</script>

<nav class="path-crumbs" aria-label={label}>
  <ol>
    {#each crumbs as c, i (c.path)}
      <li>
        {#if i > 0}<span class="sep" aria-hidden="true"><Icon name="chevron-right" size={14} /></span>{/if}
        {#if i === crumbs.length - 1}
          <span class="crumb current" aria-current="location">
            {#if i === 0}<Icon name={icon} size={16} />{/if}<span class="text" title={c.label}>{c.label}</span>
          </span>
        {:else}
          <button class="crumb" {disabled} onclick={() => onnavigate(c.path)}>
            {#if i === 0}<Icon name={icon} size={16} />{/if}<span class="text" title={c.label}>{c.label}</span>
          </button>
        {/if}
      </li>
    {/each}
  </ol>
</nav>

<style>
  .path-crumbs {
    min-width: 0;
  }
  ol {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 2px;
    margin: 0;
    padding: 0;
    list-style: none;
  }
  li {
    display: flex;
    align-items: center;
    gap: 2px;
    min-width: 0;
  }
  .sep {
    display: inline-flex;
    color: var(--muted);
    opacity: 0.7;
  }
  .crumb {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    min-height: 32px;
    padding: 4px 8px;
    border-radius: var(--radius-sm);
    font-size: 0.9rem;
    max-width: 100%;
  }
  button.crumb {
    background: none;
    border: 1px solid transparent;
    color: var(--muted);
    font-weight: 500;
  }
  button.crumb:hover:not(:disabled) {
    color: var(--text);
    background: var(--card-2);
    border-color: transparent;
  }
  .current {
    color: var(--text);
    font-weight: 600;
  }
  .text {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    max-width: 28ch;
  }
  .crumb :global(.icon) {
    color: var(--muted);
  }
</style>
