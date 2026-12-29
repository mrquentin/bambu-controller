<script lang="ts">
  import { setTheme, theme, type ThemeChoice } from '../lib/theme.svelte';
  import { t, type MessageKey } from '../lib/i18n.svelte';
  import { slidingPill } from '../lib/motion';
  import Icon, { type IconName } from './Icon.svelte';

  const options: { value: ThemeChoice; icon: IconName; label: MessageKey }[] = [
    { value: 'light', icon: 'sun', label: 'theme.light' },
    { value: 'system', icon: 'monitor', label: 'theme.system' },
    { value: 'dark', icon: 'moon', label: 'theme.dark' },
  ];
</script>

<div class="switch" use:slidingPill role="radiogroup" aria-label={t('theme.label')}>
  {#each options as o}
    <button
      role="radio"
      aria-checked={theme.choice === o.value}
      class:on={theme.choice === o.value}
      title={t('theme.title', { theme: t(o.label) })}
      aria-label={t(o.label)}
      onclick={() => setTheme(o.value)}
    >
      <Icon name={o.icon} size={16} />
    </button>
  {/each}
</div>

<style>
  .switch {
    position: relative;
    isolation: isolate;
    display: inline-flex;
    border: 1px solid var(--border);
    border-radius: 999px;
    padding: 2px;
    background: var(--bg);
  }
  button {
    border: none;
    background: transparent;
    border-radius: 999px;
    width: 30px;
    height: 26px;
    padding: 0;
    color: var(--muted);
  }
  button:hover:not(.on) {
    background: transparent;
    color: var(--text);
  }
  button.on,
  button.on:hover {
    background: transparent;
    color: var(--text);
  }
  /* The selected button's background (see slidingPill). */
  .switch::before {
    content: '';
    position: absolute;
    z-index: -1;
    inset: 2px auto 2px 0;
    width: var(--pill-w, 0);
    transform: translateX(var(--pill-x, 0));
    border-radius: 999px;
    background: var(--card-2);
    box-shadow: 0 0 0 1px var(--border);
  }
  .switch:global([data-pill='ready'])::before {
    transition:
      transform var(--dur-fast) var(--ease-out),
      width var(--dur-fast) var(--ease-out);
  }
  @media (prefers-reduced-motion: reduce) {
    .switch:global([data-pill='ready'])::before {
      transition: none;
    }
  }
</style>
