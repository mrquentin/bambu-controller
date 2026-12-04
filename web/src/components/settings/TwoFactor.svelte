<script lang="ts">
  import { onMount } from 'svelte';
  import type { RecoveryCodes, TwoFactorSetup, TwoFactorStatus } from '../../../../shared/api.ts';
  import { api } from '../../lib/api';
  import { formatDate, t } from '../../lib/i18n.svelte';
  import { session } from '../../lib/session.svelte';
  import { orToast, toast, toastError } from '../../lib/toast.svelte';

  let status = $state<TwoFactorStatus | null>(null);
  /** Enrollment: the new key, waiting for a code from the app. */
  let setup = $state<TwoFactorSetup | null>(null);
  /** Recovery codes just created: shown once. */
  let codes = $state<string[] | null>(null);
  /** The password + code form, for turning it off or for new recovery codes. */
  let action = $state<'disable' | 'regenerate' | null>(null);

  let password = $state('');
  let code = $state('');
  let busy = $state(false);

  const load = async () => (status = await orToast(api<TwoFactorStatus>('/api/auth/2fa'), null));
  onMount(load);

  const qrSrc = $derived(setup ? `data:image/svg+xml;base64,${btoa(setup.qrSvg)}` : '');
  const groupedSecret = $derived(setup ? setup.secret.match(/.{1,4}/g)!.join(' ') : '');

  function reset() {
    password = '';
    code = '';
    action = null;
  }

  async function run(fn: () => Promise<void>) {
    busy = true;
    try {
      await fn();
    } catch (err) {
      toastError(err);
    } finally {
      busy = false;
    }
  }

  const start = (event: SubmitEvent) => {
    event.preventDefault();
    return run(async () => {
      setup = await api<TwoFactorSetup>('/api/auth/2fa/setup', { body: { password } });
      reset();
    });
  };

  const confirm = (event: SubmitEvent) => {
    event.preventDefault();
    return run(async () => {
      codes = (await api<RecoveryCodes>('/api/auth/2fa/enable', { body: { code: code.trim() } })).recoveryCodes;
      setup = null;
      reset();
      toast(t('twoFactor.enabled'), 'success');
      await load();
    });
  };

  const submitAction = (event: SubmitEvent) => {
    event.preventDefault();
    return run(async () => {
      if (action === 'disable') {
        await api('/api/auth/2fa/disable', { body: { password, code: code.trim() } });
        codes = null;
        toast(t('twoFactor.disabled'), 'success');
      } else {
        codes = (await api<RecoveryCodes>('/api/auth/2fa/recovery-codes', { body: { password, code: code.trim() } })).recoveryCodes;
      }
      reset();
      await load();
    });
  };

  async function copyCodes() {
    try {
      await navigator.clipboard.writeText(codes!.join('\n'));
      toast(t('twoFactor.codesCopied'), 'success');
    } catch {
      toast(t('users.copyManually'), 'info');
    }
  }

  function downloadCodes() {
    const text = `Bambu Controller — ${session.user?.username ?? ''}\n\n${codes!.join('\n')}\n`;
    const url = URL.createObjectURL(new Blob([text], { type: 'text/plain' }));
    const a = document.createElement('a');
    a.href = url;
    a.download = 'bambu-controller-recovery-codes.txt';
    a.click();
    URL.revokeObjectURL(url);
  }
</script>

<section class="card stack">
  <header style="margin:0">
    <h2>{t('twoFactor.title')}</h2>
    {#if status}
      <span class="badge {status.enabled ? 'tone-ok' : 'tone-muted'}">{status.enabled ? t('twoFactor.on') : t('twoFactor.off')}</span>
    {/if}
  </header>

  {#if codes}
    <div class="alert info stack">
      <strong>{t('twoFactor.codesTitle')}</strong>
      <span class="small">{t('twoFactor.codesHint')}</span>
      <ol class="codes mono">
        {#each codes as c}<li>{c}</li>{/each}
      </ol>
      <div class="row">
        <button class="small" onclick={copyCodes}>{t('users.copy')}</button>
        <button class="small" onclick={downloadCodes}>{t('common.download')}</button>
        <button class="small ghost" onclick={() => (codes = null)}>{t('twoFactor.codesSaved')}</button>
      </div>
    </div>
  {/if}

  {#if !status}
    <p class="muted">{t('common.loading')}</p>
  {:else if status.enabled}
    <p class="muted small" style="margin:0">
      {t('twoFactor.enabledSince', { date: formatDate(status.enabledAt ?? 0, { dateStyle: 'medium' }) })}
      {t('twoFactor.codesLeft', { count: status.recoveryCodesLeft })}
    </p>
    {#if status.recoveryCodesLeft <= 3}<div class="alert warn">{t('twoFactor.codesLow')}</div>{/if}
    {#if action}
      <form class="stack" onsubmit={submitAction}>
        <p class="muted small" style="margin:0">{action === 'disable' ? t('twoFactor.disableHint') : t('twoFactor.regenerateHint')}</p>
        <label class="field">
          {t('settings.currentPassword')}
          <input type="password" bind:value={password} autocomplete="current-password" required />
        </label>
        <label class="field">
          {t('twoFactor.codeOrRecovery')}
          <input bind:value={code} autocomplete="one-time-code" spellcheck="false" required maxlength="32" />
        </label>
        <div class="row">
          <button class={action === 'disable' ? 'danger' : 'primary'} disabled={busy}>
            {action === 'disable' ? t('twoFactor.disable') : t('twoFactor.regenerate')}
          </button>
          <button type="button" class="ghost" onclick={reset}>{t('common.cancel')}</button>
        </div>
      </form>
    {:else}
      <div class="row">
        <button onclick={() => (action = 'regenerate')}>{t('twoFactor.regenerate')}</button>
        <button class="danger" onclick={() => (action = 'disable')}>{t('twoFactor.disable')}</button>
      </div>
    {/if}
  {:else if setup}
    <ol class="steps stack">
      <li>
        {t('twoFactor.scan')}
        <img class="qr" src={qrSrc} alt={t('twoFactor.qrAlt')} width="212" height="212" />
        <details>
          <summary class="small">{t('twoFactor.cantScan')}</summary>
          <div class="stack small">
            <span>{t('twoFactor.enterKey')}</span>
            <code class="mono secret">{groupedSecret}</code>
            <span class="muted">{t('twoFactor.keyDetails')}</span>
            <a href={setup.uri} class="small">{t('twoFactor.openInApp')}</a>
          </div>
        </details>
      </li>
      <li>
        <form class="stack" onsubmit={confirm}>
          <label class="field">
            {t('twoFactor.enterCode')}
            <input bind:value={code} inputmode="numeric" autocomplete="one-time-code" pattern="[0-9 ]*" maxlength="7" required placeholder="123456" />
          </label>
          <div class="row">
            <button class="primary" disabled={busy}>{t('twoFactor.turnOn')}</button>
            <button type="button" class="ghost" onclick={() => ((setup = null), reset())}>{t('common.cancel')}</button>
          </div>
        </form>
      </li>
    </ol>
  {:else if session.proxy}
    <p class="muted small" style="margin:0">{t('twoFactor.proxyHint')}</p>
  {:else}
    <p class="muted small" style="margin:0">{t('twoFactor.intro')}</p>
    <form class="stack" onsubmit={start}>
      <label class="field">
        {t('settings.currentPassword')}
        <input type="password" bind:value={password} autocomplete="current-password" required />
      </label>
      <div><button class="primary" disabled={busy}>{t('twoFactor.setUp')}</button></div>
    </form>
  {/if}
</section>

<style>
  .qr {
    display: block;
    margin: 8px 0;
    border-radius: var(--radius-sm);
    background: #fff;
  }
  .steps {
    margin: 0;
    padding-left: 20px;
  }
  .secret {
    word-break: break-all;
    font-size: 1rem;
    letter-spacing: 0.05em;
  }
  .codes {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(150px, 1fr));
    gap: 4px 16px;
    margin: 0;
    padding-left: 24px;
  }
</style>
