<script lang="ts">
  import type { LoginResult } from '../../../shared/api.ts';
  import { ACCOUNT } from '../../../shared/forms.ts';
  import { api } from '../lib/api';
  import { i18n, t } from '../lib/i18n.svelte';

  let { setup, mail, onAuthenticated }: { setup: boolean; mail: boolean; onAuthenticated: () => void } = $props();

  /** "Forgot password?" view, and whether its request was sent. */
  let forgot = $state(false);
  let forgotSent = $state(false);

  let username = $state('');
  let password = $state('');
  let confirm = $state('');
  let error = $state<string | null>(null);
  let busy = $state(false);

  /** Second step (two-factor authentication on): the challenge from the password step. */
  let challenge = $state<string | null>(null);
  let code = $state('');
  let recovery = $state(false);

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
        code = '';
        recovery = false;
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

  function cancelCode() {
    challenge = null;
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
    <p class="muted small" style="margin:0">{recovery ? t('login.recoveryHint') : t('login.codeHint')}</p>
    {#if recovery}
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
    {#if error}<div class="alert error">{error}</div>{/if}
    <button class="primary" type="submit" disabled={busy}>{busy ? t('login.pleaseWait') : t('login.verify')}</button>
    <button type="button" class="link" onclick={() => ((recovery = !recovery), (code = ''), (error = null))}>
      {recovery ? t('login.useApp') : t('login.useRecovery')}
    </button>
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
      {#if error}<div class="alert error">{error}</div>{/if}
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

    {#if error}<div class="alert error">{error}</div>{/if}

    <button class="primary" type="submit" disabled={busy}>
      {busy ? t('login.pleaseWait') : setup ? t('login.createAccount') : t('login.signIn')}
    </button>
    {#if !setup}
      <button type="button" class="link forgot" onclick={() => showForgot(true)}>{t('forgot.link')}</button>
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
</style>
