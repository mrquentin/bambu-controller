<script lang="ts">
  import type { SessionUser } from '../../../../shared/api.ts';
  import { ACCOUNT } from '../../../../shared/forms.ts';
  import { api } from '../../lib/api';
  import { t } from '../../lib/i18n.svelte';
  import { session } from '../../lib/session.svelte';
  import { toast, toastError } from '../../lib/toast.svelte';

  let { user }: { user: SessionUser } = $props();

  // svelte-ignore state_referenced_locally (the form starts from the saved address)
  let email = $state(user.email ?? '');
  let password = $state('');
  let busy = $state(false);

  async function save(event: SubmitEvent) {
    event.preventDefault();
    busy = true;
    try {
      await api('/api/auth/email', { method: 'PUT', body: { email: email.trim() || null, password } });
      password = '';
      toast(email.trim() ? t('profile.emailSaved') : t('profile.emailRemoved'), 'success');
      await session.refresh();
    } catch (err) {
      toastError(err);
    } finally {
      busy = false;
    }
  }
</script>

<section class="card stack">
  <header style="margin:0"><h2>{t('profile.title')}</h2></header>
  <dl class="facts">
    <dt>{t('common.username')}</dt>
    <dd>{user.username}</dd>
    <dt>{t('users.role')}</dt>
    <dd>{t(`role.${user.role}`)} <span class="muted small">· {t(`role.${user.role}.description`)}</span></dd>
  </dl>
</section>

<section class="card">
  <header><h2>{t('common.email')}</h2></header>
  <form class="stack" onsubmit={save}>
    <p class="muted small" style="margin:0">
      {session.mail ? t('profile.emailHintMail') : t('profile.emailHint')}
    </p>
    <label class="field">
      {t('common.email')}
      <input type="email" bind:value={email} autocomplete="email" maxlength={ACCOUNT.email.maxLength} placeholder="you@example.com" />
    </label>
    <label class="field">
      {t('settings.currentPassword')}
      <input type="password" bind:value={password} autocomplete="current-password" required />
    </label>
    <div><button class="primary" disabled={busy || email.trim() === (user.email ?? '')}>{t('profile.saveEmail')}</button></div>
  </form>
</section>

<style>
  .facts {
    display: grid;
    grid-template-columns: max-content 1fr;
    gap: 6px 16px;
    margin: 0;
  }
  .facts dt {
    color: var(--muted);
  }
  .facts dd {
    margin: 0;
  }
</style>
