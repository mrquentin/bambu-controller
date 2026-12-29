<script lang="ts">
  import { onMount } from 'svelte';
  import { flip } from 'svelte/animate';
  import { quintOut } from 'svelte/easing';
  import type { AuthState } from '../../shared/api.ts';
  import { NetworkError, api, authEvents } from './lib/api';
  import { t } from './lib/i18n.svelte';
  import { duration, toastMotion } from './lib/motion';
  import { match, navigate, printerRoute, replaceRoute, route } from './lib/router.svelte';
  import { toast, toasts } from './lib/toast.svelte';
  import type { SecondFactorMethod } from '../../shared/api.ts';
  import type { MessageKey } from './lib/i18n.svelte';
  import RequireTwoFactor from './pages/RequireTwoFactor.svelte';
  import Login from './pages/Login.svelte';
  import Printers from './pages/Printers.svelte';
  import AddPrinter from './pages/AddPrinter.svelte';
  import PrinterDetail from './pages/PrinterDetail.svelte';
  import EditPrinter from './pages/EditPrinter.svelte';
  import Settings from './pages/Settings.svelte';
  import History from './pages/History.svelte';
  import Filament from './pages/Filament.svelte';
  import Library from './pages/Library.svelte';
  import Timelapses from './pages/Timelapses.svelte';
  import Dock from './components/Dock.svelte';
  import Icon from './components/Icon.svelte';
  import EmptyState from './components/EmptyState.svelte';
  import { dock, toggleDock } from './lib/dock.svelte';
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
    oidc: null,
  });

  // Server unreachable on startup: keep "Loading…" (the offline banner explains) and retry on reconnect.
  let retryAuth = false;
  async function refreshAuth() {
    try {
      const s = await api('/api/auth/state');
      auth = { loading: false, setupRequired: s.setupRequired, user: s.user, mail: s.mail, proxy: s.proxy, oidc: s.oidc ?? null };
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
    const onTwoFactor = () => refreshAuth();
    authEvents.addEventListener('unauthorized', onUnauthorized);
    authEvents.addEventListener('twofactor', onTwoFactor);
    return () => {
      authEvents.removeEventListener('unauthorized', onUnauthorized);
      authEvents.removeEventListener('twofactor', onTwoFactor);
    };
  });

  // Before the DOM updates, so pages see the role from their first render.
  $effect.pre(() => {
    session.user = auth.user;
    session.mail = auth.mail;
    session.proxy = auth.proxy;
    session.oidc = auth.oidc;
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

  let topbarHeight = $state(53);

  async function linkUsed() {
    await refreshAuth();
    navigate('/');
  }

  /** Back from the OIDC provider (#/oidc?…): a sign-in, a second step to complete, a linked account, or why it failed. */
  let oidcChallenge = $state<{ challenge: string; methods: SecondFactorMethod[] } | null>(null);
  let oidcError = $state<string | null>(null);
  const OIDC_ERRORS: Record<string, MessageKey> = {
    expired: 'oidc.error.expired',
    denied: 'oidc.error.denied',
    'not-allowed': 'oidc.error.notAllowed',
    'no-account': 'oidc.error.noAccount',
    'username-taken': 'oidc.error.usernameTaken',
    'invalid-username': 'oidc.error.invalidUsername',
    'linked-elsewhere': 'oidc.error.linkedElsewhere',
    'already-linked': 'oidc.error.alreadyLinked',
    unreachable: 'oidc.error.unreachable',
    disabled: 'oidc.error.disabled',
  };
  $effect(() => {
    if (auth.loading || !route.path.startsWith('/oidc?')) return;
    const params = new URLSearchParams(route.path.slice('/oidc?'.length));
    const error = params.get('error');
    const challenge = params.get('challenge');
    if (params.get('linked')) {
      toast(t('oidc.linked'), 'success');
      replaceRoute('/settings/sso');
    } else if (challenge) {
      oidcChallenge = { challenge, methods: (params.get('methods') ?? 'totp').split(',').filter(Boolean) as SecondFactorMethod[] };
      replaceRoute('/');
    } else if (error) {
      const message = t(OIDC_ERRORS[error] ?? 'oidc.error.failed', { label: auth.oidc ?? 'SSO' });
      if (auth.user) {
        toast(message, 'error');
        replaceRoute('/settings/sso');
      } else {
        oidcError = message;
        replaceRoute('/');
      }
    } else {
      replaceRoute('/');
      refreshAuth();
    }
  });
</script>

<OfflineBanner />

{#if auth.loading}
  <div class="empty">{t('common.loading')}</div>
{:else if link}
  <div class="corner"><ThemeSwitcher /></div>
  {#key link.token}<AccountLink token={link.token} signedInAs={auth.user?.username ?? null} onDone={linkUsed} />{/key}
{:else if !auth.user}
  <div class="corner"><ThemeSwitcher /></div>
  {#key oidcChallenge}
    <Login
      setup={auth.setupRequired}
      mail={auth.mail}
      oidc={auth.oidc}
      challenge={oidcChallenge}
      error={oidcError}
      onAuthenticated={() => ((oidcChallenge = null), (oidcError = null), refreshAuth())}
    />
  {/key}
{:else if auth.user.twoFactorSetupRequired}
  <div class="corner"><ThemeSwitcher /></div>
  <RequireTwoFactor user={auth.user} onLogout={logout} />
{:else}
  <nav class="topbar" bind:offsetHeight={topbarHeight}>
    <button
      class="dock-toggle ghost"
      onclick={toggleDock}
      aria-controls="dock"
      aria-expanded={dock.expanded || dock.drawer}
      title={t('dock.toggle')}
      aria-label={t('dock.toggle')}
    >
      <Icon name="dock" />
    </button>
    <a class="brand" href="#/" aria-label="Bambu Controller">
      <img src="/favicon.svg" alt="" width="28" height="28" />
      <span class="brand-name">Bambu Controller</span>
    </a>
    <span class="spacer"></span>
    <ThemeSwitcher />
    <AccountMenu user={auth.user} proxy={auth.proxy} onLogout={logout} />
  </nav>

  <div class="shell" style="--topbar-height: {topbarHeight}px">
    <Dock />
    <main class="main">
      {#if route.path === '/'}
        <Printers />
      {:else if route.path === '/add' && can('admin')}
        <AddPrinter />
      {:else if settings}
        <Settings section={settings.section} user={auth.user} />
      {:else if route.path === '/history'}
        <History />
      {:else if route.path === '/filament'}
        <Filament />
      {:else if route.path === '/timelapses'}
        <Timelapses />
      {:else if route.path === '/library'}
        <Library />
      {:else if edit && can('admin')}
        {#key edit.id}<EditPrinter id={Number(edit.id)} />{/key}
      {:else if detail}
        {#key detail.id}<PrinterDetail id={detail.id} tab={detail.tab} />{/key}
      {:else}
        <div class="container">
          <EmptyState icon="search" card title={t('app.notFound')} text={t('app.notFoundHint')}>
            {#snippet action()}
              <a class="btn primary" href="#/"><Icon name="printer" size={16} /> {t('app.backToPrinters')}</a>
            {/snippet}
          </EmptyState>
        </div>
      {/if}
    </main>
  </div>
{/if}

<div class="toasts">
  {#each toasts as t (t.id)}
    <div class="toast {t.kind}" transition:toastMotion animate:flip={{ duration: duration(250), easing: quintOut }}>{t.message}</div>
  {/each}
</div>

<ConfirmDialog />

<style>
  .corner {
    position: fixed;
    top: 12px;
    right: 12px;
  }
  .shell {
    display: flex;
    align-items: flex-start;
  }
  .main {
    flex: 1;
    min-width: 0;
  }
  /* Each page fades in as it opens (and when its data replaces "Loading…"). */
  .main > :global(:is(.container, .empty)) {
    --enter-y: 6px;
    animation: enter 200ms var(--ease-out);
  }
  @media (prefers-reduced-motion: reduce) {
    .main > :global(:is(.container, .empty)) {
      animation: none;
    }
  }
  .dock-toggle {
    width: 36px;
    height: 36px;
    padding: 0;
    display: inline-grid;
    place-items: center;
  }
</style>
