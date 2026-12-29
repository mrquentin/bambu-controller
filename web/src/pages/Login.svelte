<script lang="ts">
  import type { LoginResult, PasskeyRequestOptions, SecondFactorMethod } from '../../../shared/api.ts';
  import { ACCOUNT } from '../../../shared/forms.ts';
  import { api } from '../lib/api';
  import { i18n, t } from '../lib/i18n.svelte';
  import { getPasskey, passkeyCancelled, passkeysSupported } from '../lib/webauthn';

  let {
    setup,
    mail,
    oidc = null,
    challenge: initialChallenge = null,
    error: initialError = null,
    onAuthenticated,
  }: {
    setup: boolean;
    mail: boolean;
    /** OIDC sign-in's button label, when it is set up. */
    oidc?: string | null;
    /** A second step to complete (after signing in at the OIDC provider). */
    challenge?: { challenge: string; methods: SecondFactorMethod[] } | null;
    /** Why the OIDC sign-in failed. */
    error?: string | null;
    onAuthenticated: () => void;
  } = $props();

  const canUsePasskeys = passkeysSupported();

  /** "Forgot password?" view, and whether its request was sent. */
  let forgot = $state(false);
  let forgotSent = $state(false);

  let username = $state('');
  let password = $state('');
  let confirm = $state('');
  // svelte-ignore state_referenced_locally
  let error = $state<string | null>(initialError);
  let busy = $state(false);

  /** Second step (two-factor authentication on): the challenge from the password step, and the account's second factors. */
  // svelte-ignore state_referenced_locally
  let challenge = $state<string | null>(initialChallenge?.challenge ?? null);
  // svelte-ignore state_referenced_locally
  let methods = $state<SecondFactorMethod[]>(initialChallenge?.methods ?? ['totp']);
  let code = $state('');
  /** How the second step is answered. */
  // svelte-ignore state_referenced_locally
  let mode = $state<'totp' | 'passkey' | 'recovery'>(defaultMode(initialChallenge?.methods ?? ['totp']));

  function defaultMode(list: SecondFactorMethod[]): 'totp' | 'passkey' | 'recovery' {
    if (list.includes('passkey') && canUsePasskeys) return 'passkey';
    if (list.includes('totp')) return 'totp';
    return 'recovery';
  }

  async function submit(event: SubmitEvent) {
    event.preventDefault();
    error = null;
    if (setup && password !== confirm) {
      error = t('login.passwordMismatch');
      return;
    }
    busy = true;
    try {
      const result = await api<LoginResult>(setup ? '/api/auth/setup' : '/api/auth/login', { body: { username, password } });
      if ('twoFactor' in result) {
        challenge = result.challenge;
        methods = result.methods ?? ['totp'];
        mode = defaultMode(methods);
        code = '';
        password = '';
        return;
      }
      onAuthenticated();
    } catch (err) {
      error = (err as Error).message;
    } finally {
      busy = false;
    }
  }

  async function submitCode(event: SubmitEvent) {
    event.preventDefault();
    error = null;
    busy = true;
    try {
      await api('/api/auth/login/2fa', { body: { challenge, code: code.trim() } });
      onAuthenticated();
    } catch (err) {
      error = (err as Error).message;
      code = '';
      // Expired or too many wrong codes: back to the password.
      if ((err as { status?: number }).status === 401) challenge = null;
    } finally {
      busy = false;
    }
  }

  /** The second step with a passkey. */
  async function usePasskey() {
    error = null;
    busy = true;
    try {
      const options = await api<PasskeyRequestOptions>('/api/auth/login/2fa/passkey-options', { body: { challenge } });
      const passkey = await getPasskey(options);
      await api('/api/auth/login/2fa', { body: { challenge, passkey } });
      onAuthenticated();
    } catch (err) {
      if (passkeyCancelled(err)) return;
      error = (err as Error).message;
      if ((err as { status?: number }).status === 401) challenge = null;
    } finally {
      busy = false;
    }
  }

  /** Passwordless: any passkey registered here signs in on its own. */
  async function signInWithPasskey() {
    error = null;
    busy = true;
    try {
      const options = await api<PasskeyRequestOptions>('/api/auth/passkey/options', { method: 'POST' });
      const passkey = await getPasskey(options);
      await api('/api/auth/passkey/login', { body: { passkey } });
      onAuthenticated();
    } catch (err) {
      if (!passkeyCancelled(err)) error = (err as Error).message;
    } finally {
      busy = false;
    }
  }

  async function signInWithOidc() {
    error = null;
    busy = true;
    try {
      const { url } = await api<{ url: string }>('/api/auth/oidc/start', { method: 'POST' });
      location.href = url;
    } catch (err) {
      error = (err as Error).message;
      busy = false;
    }
  }

  function cancelCode() {
    challenge = null;
    error = null;
  }

  function switchMode(next: 'totp' | 'passkey' | 'recovery') {
    mode = next;
    code = '';
    error = null;
  }

  async function requestReset(event: SubmitEvent) {
    event.preventDefault();
    error = null;
    busy = true;
    try {
      await api('/api/auth/forgot', { body: { login: username, locale: i18n.locale } });
      forgotSent = true;
    } catch (err) {
      error = (err as Error).message;
    } finally {
      busy = false;
    }
  }

  function showForgot(show: boolean) {
    forgot = show;
    forgotSent = false;
    error = null;
  }
</script>

{#if challenge}
<div class="wrap">
  <form class="card stack" onsubmit={submitCode}>
    <div class="row">
      <img src="/favicon.svg" alt="" width="36" height="36" />
      <div>
        <h1>Bambu Controller</h1>
        <div class="muted small">{t('login.twoFactorTitle')}</div>
      </div>
    </div>
    <p class="muted small" style="margin:0">
      {mode === 'recovery' ? t('login.recoveryHint') : mode === 'passkey' ? t('login.passkeyHint') : t('login.codeHint')}
    </p>
    {#if mode === 'passkey'}
      {#if error}<div class="alert error shake">{error}</div>{/if}
      <!-- svelte-ignore a11y_autofocus -->
      <button class="primary" type="button" disabled={busy} onclick={usePasskey} autofocus>
        {busy ? t('login.pleaseWait') : t('login.usePasskey')}
      </button>
    {:else if mode === 'recovery'}
      <label class="field">
        {t('twoFactor.recoveryCode')}
        <!-- svelte-ignore a11y_autofocus -->
        <input bind:value={code} autocomplete="off" autocapitalize="characters" spellcheck="false" required maxlength="32" placeholder="xxxx-xxxx-xxxx" autofocus />
      </label>
    {:else}
      <label class="field">
        {t('twoFactor.code')}
        <!-- svelte-ignore a11y_autofocus -->
        <input bind:value={code} inputmode="numeric" autocomplete="one-time-code" pattern="[0-9 ]*" required maxlength="7" placeholder="123456" autofocus />
      </label>
    {/if}
    {#if mode !== 'passkey'}
      {#if error}<div class="alert error shake">{error}</div>{/if}
      <button class="primary" type="submit" disabled={busy}>{busy ? t('login.pleaseWait') : t('login.verify')}</button>
    {/if}
    {#if mode !== 'passkey' && methods.includes('passkey') && canUsePasskeys}
      <button type="button" class="link" onclick={() => switchMode('passkey')}>{t('login.usePasskeyInstead')}</button>
    {/if}
    {#if mode !== 'totp' && methods.includes('totp')}
      <button type="button" class="link" onclick={() => switchMode('totp')}>{t('login.useApp')}</button>
    {/if}
    {#if mode !== 'recovery'}
      <button type="button" class="link" onclick={() => switchMode('recovery')}>{t('login.useRecovery')}</button>
    {/if}
    <button type="button" class="link" onclick={cancelCode}>{t('forgot.back')}</button>
  </form>
</div>
{:else if forgot}
<div class="wrap">
  <form class="card stack" onsubmit={requestReset}>
    <div class="row">
      <img src="/favicon.svg" alt="" width="36" height="36" />
      <div>
        <h1>Bambu Controller</h1>
        <div class="muted small">{t('forgot.title')}</div>
      </div>
    </div>
    {#if !mail}
      <div class="alert info">{t('forgot.askAdmin')}</div>
    {:else if forgotSent}
      <div class="alert info">{t('forgot.sent')}</div>
    {:else}
      <p class="muted small" style="margin:0">{t('forgot.hint')}</p>
      <label class="field">
        {t('login.usernameOrEmail')}
        <input bind:value={username} autocomplete="username" required maxlength={ACCOUNT.email.maxLength} />
      </label>
      {#if error}<div class="alert error shake">{error}</div>{/if}
      <button class="primary" type="submit" disabled={busy}>{busy ? t('login.pleaseWait') : t('forgot.send')}</button>
    {/if}
    <button type="button" class="link" onclick={() => showForgot(false)}>{t('forgot.back')}</button>
  </form>
</div>
{:else}

<div class="wrap">
  <form class="card stack" onsubmit={submit}>
    <div class="row">
      <img src="/favicon.svg" alt="" width="36" height="36" />
      <div>
        <h1>Bambu Controller</h1>
        <div class="muted small">{setup ? t('login.createFirst') : t('login.signInToContinue')}</div>
      </div>
    </div>

    {#if setup}
      <div class="alert info">{t('login.noAccount')}</div>
    {/if}

    <label class="field">
      {setup ? t('common.username') : t('login.usernameOrEmail')}
      <input
        bind:value={username}
        autocomplete="username"
        required
        minlength={ACCOUNT.username.minLength}
        maxlength={setup ? ACCOUNT.username.maxLength : ACCOUNT.email.maxLength}
      />
    </label>
    <label class="field">
      {t('common.password')}
      <input
        type="password"
        bind:value={password}
        autocomplete={setup ? 'new-password' : 'current-password'}
        required
        minlength={setup ? ACCOUNT.password.minLength : undefined}
        maxlength={ACCOUNT.password.maxLength}
      />
    </label>
    {#if setup}
      <span class="muted small">{t('auth.passwordHint')}</span>
      <label class="field">
        {t('login.confirmPassword')}
        <input type="password" bind:value={confirm} autocomplete="new-password" required />
      </label>
    {/if}

    {#if error}<div class="alert error shake">{error}</div>{/if}

    <button class="primary" type="submit" disabled={busy}>
      {busy ? t('login.pleaseWait') : setup ? t('login.createAccount') : t('login.signIn')}
    </button>
    {#if !setup}
      <button type="button" class="link forgot" onclick={() => showForgot(true)}>{t('forgot.link')}</button>
      {#if canUsePasskeys || oidc}
        <div class="divider muted small"><span>{t('login.or')}</span></div>
      {/if}
      {#if canUsePasskeys}
        <button type="button" disabled={busy} onclick={signInWithPasskey}>{t('login.withPasskey')}</button>
      {/if}
      {#if oidc}
        <button type="button" disabled={busy} onclick={signInWithOidc}>{t('login.withOidc', { label: oidc })}</button>
      {/if}
    {/if}
  </form>
</div>
{/if}

<style>
  .wrap {
    min-height: 100vh;
    display: grid;
    place-items: center;
    padding: 16px;
  }
  form {
    width: min(380px, 100%);
    padding: 24px;
  }
  .link {
    align-self: center;
    background: none;
    border: none;
    padding: 4px;
    color: var(--accent);
    font-size: 0.9rem;
  }
  .link:hover {
    background: none;
    text-decoration: underline;
  }
  .divider {
    display: flex;
    align-items: center;
    gap: 12px;
  }
  .divider::before,
  .divider::after {
    content: '';
    flex: 1;
    border-top: 1px solid var(--border);
  }
</style>
