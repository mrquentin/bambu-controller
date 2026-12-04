<script lang="ts">
  import { onMount } from 'svelte';
  import type { AuthState } from '../../shared/api.ts';
  import { NetworkError, api, authEvents } from './lib/api';
  import { t } from './lib/i18n.svelte';
  import { match, navigate, printerRoute, route } from './lib/router.svelte';
  import { toasts } from './lib/toast.svelte';
  import Login from './pages/Login.svelte';
  import Printers from './pages/Printers.svelte';
  import AddPrinter from './pages/AddPrinter.svelte';
  import PrinterDetail from './pages/PrinterDetail.svelte';
  import EditPrinter from './pages/EditPrinter.svelte';
  import Settings from './pages/Settings.svelte';
  import History from './pages/History.svelte';
  import AccountMenu from './components/AccountMenu.svelte';
  import AccountLink from './pages/AccountLink.svelte';
  import { can, session } from './lib/session.svelte';
  import ThemeSwitcher from './components/ThemeSwitcher.svelte';
  import ConfirmDialog from './components/ConfirmDialog.svelte';
  import OfflineBanner from './components/OfflineBanner.svelte';
  import { connectivity } from './lib/connectivity.svelte';

  let auth = $state<AuthState & { loading: boolean }>({
    loading: true,
    setupRequired: false,
    user: null,
    mail: false,
    proxy: false,
  });

  // Server unreachable on startup: keep "Loading…" (the offline banner explains) and retry on reconnect.
  let retryAuth = false;
  async function refreshAuth() {
    try {
      const s = await api('/api/auth/state');
      auth = { loading: false, setupRequired: s.setupRequired, user: s.user, mail: s.mail, proxy: s.proxy };
    } catch (err) {
      if (err instanceof NetworkError && auth.loading) retryAuth = true;
      else auth = { ...auth, loading: false };
    }
  }

  $effect(() => {
    if (connectivity.serverReachable && retryAuth) {
      retryAuth = false;
      refreshAuth();
    }
  });

  async function logout() {
    await api('/api/auth/logout', { method: 'POST' }).catch(() => {});
    auth.user = null;
    navigate('/');
  }

  onMount(() => {
    refreshAuth();
    const onUnauthorized = () => (auth.user = null);
    authEvents.addEventListener('unauthorized', onUnauthorized);
    return () => authEvents.removeEventListener('unauthorized', onUnauthorized);
  });

  // Before the DOM updates, so pages see the role from their first render.
  $effect.pre(() => {
    session.user = auth.user;
    session.mail = auth.mail;
    session.proxy = auth.proxy;
    session.refresh = refreshAuth;
  });

  const detail = $derived(printerRoute(route.path));
  const edit = $derived(match('/printer/:id/edit', route.path));
  // Invitation / password reset links work whether or not someone is signed in.
  const link = $derived(match('/link/:token', route.path));
  const settings = $derived(route.path === '/settings' ? ({} as Record<string, string>) : match('/settings/:section', route.path));

  // The Users page moved into Settings: keep old bookmarks working.
  $effect(() => {
    if (route.path === '/users') navigate('/settings/users');
  });

  async function linkUsed() {
    await refreshAuth();
    navigate('/');
  }
</script>

<OfflineBanner />

{#if auth.loading}
  <div class="empty">{t('common.loading')}</div>
{:else if link}
  <div class="corner"><ThemeSwitcher /></div>
  {#key link.token}<AccountLink token={link.token} signedInAs={auth.user?.username ?? null} onDone={linkUsed} />{/key}
{:else if !auth.user}
  <div class="corner"><ThemeSwitcher /></div>
  <Login setup={auth.setupRequired} mail={auth.mail} onAuthenticated={refreshAuth} />
{:else}
  <nav class="topbar">
    <a class="brand" href="#/" aria-label="Bambu Controller">
      <img src="/favicon.svg" alt="" width="28" height="28" />
      <span class="brand-name">Bambu Controller</span>
    </a>
    <span class="spacer"></span>
    <ThemeSwitcher />
    <a class="btn small nav-history" href="#/history">{t('nav.history')}</a>
    <AccountMenu user={auth.user} proxy={auth.proxy} onLogout={logout} />
  </nav>

  {#if route.path === '/'}
    <Printers />
  {:else if route.path === '/add' && can('admin')}
    <AddPrinter />
  {:else if settings}
    <Settings section={settings.section} user={auth.user} />
  {:else if route.path === '/history'}
    <History />
  {:else if edit && can('admin')}
    {#key edit.id}<EditPrinter id={Number(edit.id)} />{/key}
  {:else if detail}
    {#key detail.id}<PrinterDetail id={detail.id} tab={detail.tab} />{/key}
  {:else}
    <div class="empty">{t('app.notFound')} <a href="#/">{t('app.backToPrinters')}</a></div>
  {/if}
{/if}

<div class="toasts">
  {#each toasts as t (t.id)}
    <div class="toast {t.kind}">{t.message}</div>
  {/each}
</div>

<ConfirmDialog />

<style>
  .corner {
    position: fixed;
    top: 12px;
    right: 12px;
  }
  /* No room in the top bar on phones: the printer list links to it instead. */
  @media (max-width: 480px) {
    .nav-history {
      display: none;
    }
  }
</style>
