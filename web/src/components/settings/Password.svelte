<script lang="ts">
  import { ACCOUNT } from '../../../../shared/forms.ts';
  import { api } from '../../lib/api';
  import { t } from '../../lib/i18n.svelte';
  import { toast, toastError } from '../../lib/toast.svelte';

  let pw = $state({ current: '', next: '', confirm: '' });

  async function changePassword(event: SubmitEvent) {
    event.preventDefault();
    if (pw.next !== pw.confirm) return toast(t('settings.newPasswordMismatch'), 'error');
    try {
      await api('/api/auth/password', { body: { current: pw.current, next: pw.next } });
      pw = { current: '', next: '', confirm: '' };
      toast(t('settings.passwordChanged'), 'success');
    } catch (err) {
      toastError(err);
    }
  }
</script>

<section class="card">
  <header><h2>{t('settings.changePassword')}</h2></header>
  <form class="stack" onsubmit={changePassword}>
    <label class="field">{t('settings.currentPassword')}<input type="password" bind:value={pw.current} autocomplete="current-password" required /></label>
    <label class="field">{t('settings.newPassword')}<input type="password" bind:value={pw.next} autocomplete="new-password" minlength={ACCOUNT.password.minLength} maxlength={ACCOUNT.password.maxLength} required /></label>
    <label class="field">{t('settings.confirmNewPassword')}<input type="password" bind:value={pw.confirm} autocomplete="new-password" required /></label>
    <span class="muted small">{t('auth.passwordHint')}</span>
    <div><button class="primary">{t('settings.changePassword')}</button></div>
  </form>
</section>
