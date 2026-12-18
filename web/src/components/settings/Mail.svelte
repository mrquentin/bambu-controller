<script lang="ts">
  import { onMount } from 'svelte';
  import { api } from '../../lib/api';
  import { i18n, t } from '../../lib/i18n.svelte';
  import { session } from '../../lib/session.svelte';
  import { toast, toastError } from '../../lib/toast.svelte';
  import SetupHelp from './SetupHelp.svelte';

  let status = $state<{ enabled: boolean; from: string | null; publicUrl: string | null } | null>(null);
  let sending = $state(false);

  onMount(async () => {
    try {
      status = await api('/api/mail');
    } catch (err) {
      toastError(err);
    }
  });

  async function sendTest() {
    sending = true;
    try {
      const res = await api<{ to: string }>('/api/mail/test', { body: { locale: i18n.locale } });
      toast(t('mail.testSent', { to: res.to }), 'success');
    } catch (err) {
      toastError(err);
    } finally {
      sending = false;
    }
  }

  const VARIABLES = [
    ['SMTP_HOST', 'mail.varHost'],
    ['SMTP_PORT', 'mail.varPort'],
    ['SMTP_TLS', 'mail.varTls'],
    ['SMTP_USER', 'mail.varUser'],
    ['SMTP_PASSWORD', 'mail.varPassword'],
    ['SMTP_FROM', 'mail.varFrom'],
    ['PUBLIC_URL', 'mail.varPublicUrl'],
  ] as const;
</script>

<section class="card stack">
  <header style="margin:0">
    <h2>{t('mail.title')}</h2>
    {#if status}
      <span class="badge plain tone-{status.enabled ? 'ok' : 'warn'}">{status.enabled ? t('mail.on') : t('mail.off')}</span>
    {/if}
  </header>

  {#if status?.enabled}
    <dl class="facts">
      <dt>{t('mail.from')}</dt>
      <dd class="mono">{status.from}</dd>
      <dt>{t('mail.publicUrl')}</dt>
      <dd class="mono">{status.publicUrl}</dd>
    </dl>
    <p class="muted small" style="margin:0">{t('mail.enabledHint')}</p>
    <div class="row">
      <button onclick={sendTest} disabled={sending || !session.user?.email}>{sending ? t('login.pleaseWait') : t('mail.sendTest')}</button>
      <span class="muted small">
        {session.user?.email ? t('mail.testTo', { to: session.user.email }) : t('mail.needOwnEmail')}
      </span>
    </div>
  {:else if status}
    <p class="muted small" style="margin:0">{t('mail.disabledHint')}</p>
    <SetupHelp guide="email-optional">
      <p>{t('mail.setupIntro')}</p>
      <table>
        <tbody>
          {#each VARIABLES as [name, key]}
            <tr><td><code>{name}</code></td><td class="muted">{t(key)}</td></tr>
          {/each}
        </tbody>
      </table>
    </SetupHelp>
  {/if}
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
    overflow-wrap: anywhere;
  }
</style>
