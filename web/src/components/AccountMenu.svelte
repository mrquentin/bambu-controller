<script lang="ts">
  import type { SessionUser } from '../../../shared/api.ts';
  import { t } from '../lib/i18n.svelte';
  import { menu } from '../lib/motion';
  import { route } from '../lib/router.svelte';
  import Icon from './Icon.svelte';

  /** Top-right account button: who is signed in, Settings and Log out (not when the reverse proxy signs in). */
  let { user, proxy = false, onLogout }: { user: SessionUser; proxy?: boolean; onLogout: () => void } = $props();

  let open = $state(false);
  let root = $state<HTMLElement | null>(null);
  let trigger = $state<HTMLButtonElement | null>(null);

  // Navigating (Settings link, back button…) closes it.
  $effect(() => {
    void route.path;
    open = false;
  });

  function onWindowClick(event: MouseEvent) {
    if (open && root && !root.contains(event.target as Node)) open = false;
  }

  function onKeydown(event: KeyboardEvent) {
    if (open && event.key === 'Escape') {
      open = false;
      trigger?.focus();
    }
  }
</script>

<svelte:window onclick={onWindowClick} onkeydown={onKeydown} />

<div class="account" bind:this={root}>
  <button
    class="avatar"
    bind:this={trigger}
    aria-label={t('account.menu')}
    title={user.username}
    aria-haspopup="menu"
    aria-expanded={open}
    onclick={() => (open = !open)}
  >
    <svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true">
      <circle cx="12" cy="8" r="4" fill="none" stroke="currentColor" stroke-width="1.8" />
      <path d="M4 20c0-4 3.6-6.5 8-6.5s8 2.5 8 6.5" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" />
    </svg>
  </button>

  {#if open}
    <div class="menu" transition:menu role="menu" aria-label={t('account.menu')}>
      <div class="who">
        <div class="name">{user.username}</div>
        <div class="muted small">{t(`role.${user.role}`)}</div>
      </div>
      <a role="menuitem" href="#/settings" onclick={() => (open = false)}><Icon name="settings" size={18} /> {t('nav.settings')}</a>
      {#if proxy}
        <div class="muted small proxy" role="note">{t('account.viaProxy')}</div>
      {:else}
        <button role="menuitem" onclick={onLogout}><Icon name="logout" size={18} /> {t('nav.logout')}</button>
      {/if}
    </div>
  {/if}
</div>

<style>
  .account {
    position: relative;
  }
  .avatar {
    width: 34px;
    height: 34px;
    padding: 0;
    border-radius: 50%;
    display: grid;
    place-items: center;
    color: var(--text);
  }
  .avatar[aria-expanded='true'] {
    border-color: var(--accent);
  }
  .menu {
    position: absolute;
    right: 0;
    top: calc(100% + 8px);
    transform-origin: top right;
    min-width: 200px;
    max-width: min(280px, calc(100vw - 24px));
    background: var(--card);
    border: 1px solid var(--border);
    border-radius: var(--radius);
    box-shadow: 0 8px 24px var(--shadow);
    padding: 6px;
    z-index: 20;
    display: flex;
    flex-direction: column;
  }
  .proxy {
    padding: 8px 10px;
  }
  .who {
    padding: 8px 10px 10px;
    border-bottom: 1px solid var(--border);
    margin-bottom: 4px;
  }
  .name {
    font-weight: 600;
    overflow-wrap: anywhere;
  }
  .menu a,
  .menu button {
    display: flex;
    align-items: center;
    justify-content: flex-start;
    gap: 10px;
    width: 100%;
    min-height: 40px;
    text-align: left;
    padding: 8px 10px;
    border: none;
    border-radius: var(--radius-sm);
    background: none;
    color: var(--text);
    font: inherit;
  }
  .menu :global(.icon) {
    color: var(--muted);
  }
  .menu a:hover,
  .menu button:hover {
    background: var(--hover);
    text-decoration: none;
  }
</style>
