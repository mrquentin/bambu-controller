<!--
  "Setup help" disclosure: server-side setup details (environment variables,
  files, commands) kept out of the way of the plain-language text, with a link
  to the README section that covers it.

    <SetupHelp guide="email-optional">
      <p>{t('mail.setupIntro')}</p>
    </SetupHelp>
-->
<script lang="ts">
  import type { Snippet } from 'svelte';
  import { t } from '../../lib/i18n.svelte';
  import Icon from '../Icon.svelte';
  import { readme } from './links';

  /** `guide`: README heading anchor. */
  let { guide, children }: { guide?: string; children?: Snippet } = $props();
</script>

<details class="setup-help">
  <summary><Icon name="info" size={16} />{t('settings.setupHelp')}</summary>
  <div class="body stack small">
    {@render children?.()}
    {#if guide}
      <a class="tap" href={readme(guide)} target="_blank" rel="noreferrer">{t('settings.setupGuide')} <span aria-hidden="true">↗</span></a>
    {/if}
  </div>
</details>

<style>
  .setup-help {
    border: 1px solid var(--border);
    border-radius: var(--radius-sm);
    background: color-mix(in srgb, var(--card-2) 50%, transparent);
  }
  summary {
    display: flex;
    align-items: center;
    gap: 8px;
    min-height: 36px;
    padding: 6px 12px;
    color: var(--muted);
    font-size: 0.875rem;
    cursor: pointer;
    list-style: none;
    user-select: none;
  }
  summary::-webkit-details-marker {
    display: none;
  }
  summary::after {
    content: '';
    margin-left: auto;
    width: 7px;
    height: 7px;
    border-right: 1.6px solid currentColor;
    border-bottom: 1.6px solid currentColor;
    transform: translateY(-2px) rotate(45deg);
    transition: transform 0.15s;
  }
  details[open] summary::after {
    transform: translateY(2px) rotate(-135deg);
  }
  summary:hover {
    color: var(--text);
  }
  .body {
    padding: 2px 12px 12px;
    gap: 8px;
  }
  .body :global(p) {
    margin: 0;
  }
  .body :global(table) {
    margin: 0;
  }
  .body :global(td:first-child) {
    white-space: nowrap;
    vertical-align: top;
  }
  .body a {
    align-self: flex-start;
  }
</style>
