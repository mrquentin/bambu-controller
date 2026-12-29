<script lang="ts">
  import { onMount } from 'svelte';
  import type { AccountLinkPreview } from '../../../shared/api.ts';
  import { ACCOUNT } from '../../../shared/forms.ts';
  import { api } from '../lib/api';
  import { formatDate, t } from '../lib/i18n.svelte';
  import { toast } from '../lib/toast.svelte';

  /** Invitation or password reset link (`#/link/<token>`), opened signed in or not. */
  let { token, signedInAs, onDone }: { token: string; signedInAs: string | null; onDone: () => void } = $props();

  let preview = $state<AccountLinkPreview | null>(null);
  let invalid = $state<string | null>(null);
  let username = $state('');
  let email = $state('');
  let password = $state('');
  let confirm = $state('');
  let error = $state<string | null>(null);
  let busy = $state(false);

  onMount(async () => {
    try {
      preview = await api<AccountLinkPreview>('/api/auth/link', { body: { token } });
      email = preview.email ?? '';
    } catch (err) {
      invalid = (err as Error).message;
    }
  });

  async function submit(event: SubmitEvent) {
    event.preventDefault();
    error = null;
    if (password !== confirm) {
      error = t('login.passwordMismatch');
      return;
    }
    busy = true;
    try {
      const body =
        preview?.kind === 'invite'
          ? { token, username, password, ...(preview.email ? {} : { email: email.trim() || null }) }
          : { token, password };
      const result = await api<{ ok: true; signIn?: boolean }>('/api/auth/link/accept', { body });
      // A password reset doesn't get past two-factor authentication: sign in now.
      if (result?.signIn) toast(t('link.resetSignIn'), 'success');
      onDone();
    } catch (err) {
      error = (err as Error).message;
    } finally {
      busy = false;
    }
  }
</script>

<div class="wrap">
  <form class="card stack" onsubmit={submit}>
    <div class="row">
      <img src="/favicon.svg" alt="" width="36" height="36" />
      <div>
        <h1>Bambu Controller</h1>
        <div class="muted small">
          {#if preview?.kind === 'invite'}{t('link.inviteTitle')}{:else if preview}{t('link.resetTitle')}{:else}&nbsp;{/if}
        </div>
      </div>
    </div>

    {#if invalid}
      <div class="alert error">{invalid}</div>
      <a class="btn" href="#/">{t('link.toSignIn')}</a>
    {:else if !preview}
      <div class="muted">{t('common.loading')}</div>
    {:else}
      {#if preview.kind === 'invite'}
        <div class="alert info">{t('link.inviteText', { role: t(`role.${preview.role!}`) })}</div>
      {:else}
        <div class="alert info">{t('link.resetText', { name: preview.username! })}</div>
      {/if}
      {#if signedInAs}
        <div class="alert warn">{t('link.signedInWarning', { name: signedInAs })}</div>
      {/if}

      {#if preview.kind === 'invite'}
        <label class="field">
          {t('common.username')}
          <input bind:value={username} autocomplete="username" required minlength={ACCOUNT.username.minLength} maxlength={ACCOUNT.username.maxLength} />
        </label>
        <label class="field">
          {preview.email ? t('common.email') : t('link.emailOptional')}
          <input
            type="email"
            bind:value={email}
            autocomplete="email"
            readonly={!!preview.email}
            maxlength={ACCOUNT.email.maxLength}
            aria-describedby="email-hint"
          />
        </label>
        <span class="muted small" id="email-hint">{t('link.emailHint')}</span>
      {:else}
        <!-- Lets password managers file the new password under the right account. -->
        <input type="text" hidden autocomplete="username" value={preview.username} />
      {/if}
      <label class="field">
        {preview.kind === 'invite' ? t('common.password') : t('settings.newPassword')}
        <input type="password" bind:value={password} autocomplete="new-password" required minlength={ACCOUNT.password.minLength} maxlength={ACCOUNT.password.maxLength} />
      </label>
      <span class="muted small">{t('auth.passwordHint')}</span>
      <label class="field">
        {t('login.confirmPassword')}
        <input type="password" bind:value={confirm} autocomplete="new-password" required />
      </label>

      {#if error}<div class="alert error shake">{error}</div>{/if}

      <button class="primary" type="submit" disabled={busy}>
        {busy ? t('login.pleaseWait') : preview.kind === 'invite' ? t('login.createAccount') : t('link.setPassword')}
      </button>
      <span class="muted small">{t('link.expires', { date: formatDate(preview.expiresAt) })}</span>
    {/if}
  </form>
</div>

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
</style>
