<script lang="ts">
  import { onMount } from 'svelte';
  import type { PasskeyAssertion, PasskeyRequestOptions, RecoveryCodes as Codes, TwoFactorSetup, TwoFactorStatus } from '../../../../shared/api.ts';
  import { api } from '../../lib/api';
  import { formatDate, t } from '../../lib/i18n.svelte';
  import { session } from '../../lib/session.svelte';
  import { orToast, toast, toastError } from '../../lib/toast.svelte';
  import { getPasskey, passkeyCancelled, passkeysSupported } from '../../lib/webauthn';
  import RecoveryCodes from './RecoveryCodes.svelte';

  /** `onChange`: after turning the authenticator app on or off. */
  let { onChange }: { onChange?: () => void } = $props();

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
  const anyFactor = $derived(!!status && (status.enabled || status.passkeys > 0));
  const canUsePasskey = $derived(!!status && status.passkeys > 0 && passkeysSupported());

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
      if (!passkeyCancelled(err)) toastError(err);
    } finally {
      busy = false;
    }
  }

  const passwordField = () => (status?.password ? { password } : {});

  const start = (event: SubmitEvent) => {
    event.preventDefault();
    return run(async () => {
      setup = await api<TwoFactorSetup>('/api/auth/2fa/setup', { body: passwordField() });
      reset();
    });
  };

  const confirm = (event: SubmitEvent) => {
    event.preventDefault();
    return run(async () => {
      codes = (await api<Codes>('/api/auth/2fa/enable', { body: { code: code.trim() } })).recoveryCodes;
      setup = null;
      reset();
      toast(t('twoFactor.enabled'), 'success');
      await load();
      // onChange waits until the codes are saved: it may take this page away.
    });
  };

  /** Turn the app off or replace the recovery codes, confirmed with a code or (`passkey`) a passkey. */
  async function submitAction(proof: { code: string } | { passkey: PasskeyAssertion }) {
    const body = { ...passwordField(), ...proof };
    if (action === 'disable') {
      await api('/api/auth/2fa/disable', { body });
      codes = null;
      toast(t('twoFactor.disabled'), 'success');
    } else {
      codes = (await api<Codes>('/api/auth/2fa/recovery-codes', { body })).recoveryCodes;
    }
    reset();
    await load();
    onChange?.();
  }

  const submitWithCode = (event: SubmitEvent) => {
    event.preventDefault();
    return run(() => submitAction({ code: code.trim() }));
  };

  const submitWithPasskey = () =>
    run(async () => {
      const options = await api<PasskeyRequestOptions>('/api/auth/2fa/reauth-options', { method: 'POST' });
      await submitAction({ passkey: await getPasskey(options) });
    });
</script>

<section class="card stack">
  <header style="margin:0">
    <h2>{t('twoFactor.title')}</h2>
    {#if status}
      <span class="badge {anyFactor ? 'tone-ok' : 'tone-muted'}">{anyFactor ? t('twoFactor.on') : t('twoFactor.off')}</span>
    {/if}
  </header>

  {#if status?.required}
    <div class="alert info">{t('twoFactor.requiredHint')}</div>
  {/if}

  {#if codes}<RecoveryCodes {codes} onClose={() => ((codes = null), onChange?.())} />{/if}

  {#if !status}
    <p class="muted">{t('common.loading')}</p>
  {:else}
    {#if anyFactor}
      <p class="muted small" style="margin:0">
        {#if status.passkeys > 0}
          <a href="#/settings/passkeys">{t('twoFactor.passkeysCount', { count: status.passkeys })}</a>
        {/if}
        {t('twoFactor.codesLeft', { count: status.recoveryCodesLeft })}
      </p>
      {#if status.recoveryCodesLeft <= 3}<div class="alert warn">{t('twoFactor.codesLow')}</div>{/if}
    {/if}

    {#if !action}<h3>{t('twoFactor.appTitle')}</h3>{/if}
    {#if action}
      <form class="stack" onsubmit={submitWithCode}>
        <p class="muted small" style="margin:0">{action === 'disable' ? t('twoFactor.disableHint') : t('twoFactor.regenerateHint')}</p>
        {#if status.password}
          <label class="field">
            {t('settings.currentPassword')}
            <input type="password" bind:value={password} autocomplete="current-password" required />
          </label>
        {/if}
        <label class="field">
          {status.enabled ? t('twoFactor.codeOrRecovery') : t('twoFactor.recoveryCode')}
          <input bind:value={code} autocomplete="one-time-code" spellcheck="false" required maxlength="32" />
        </label>
        <div class="row">
          <button class={action === 'disable' ? 'danger' : 'primary'} disabled={busy}>
            {action === 'disable' ? t('twoFactor.disable') : t('twoFactor.regenerate')}
          </button>
          {#if canUsePasskey}
            <button type="button" disabled={busy || (status.password && !password)} onclick={submitWithPasskey}>
              {t('twoFactor.confirmWithPasskey')}
            </button>
          {/if}
          <button type="button" class="ghost" onclick={reset}>{t('common.cancel')}</button>
        </div>
      </form>
    {:else if status.enabled}
      <p class="muted small" style="margin:0">{t('twoFactor.enabledSince', { date: formatDate(status.enabledAt ?? 0, { dateStyle: 'medium' }) })}</p>
      <div class="row">
        <button onclick={() => (action = 'regenerate')}>{t('twoFactor.regenerate')}</button>
        <button class="danger" onclick={() => (action = 'disable')}>{t('twoFactor.disable')}</button>
      </div>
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
        {#if status.password}
          <label class="field">
            {t('settings.currentPassword')}
            <input type="password" bind:value={password} autocomplete="current-password" required />
          </label>
        {:else}
          <p class="muted small" style="margin:0">{t('twoFactor.noPasswordHint')}</p>
        {/if}
        <div><button class="primary" disabled={busy}>{t('twoFactor.setUp')}</button></div>
      </form>
    {/if}

    {#if anyFactor && !status.enabled && !action}
      <div><button onclick={() => (action = 'regenerate')}>{t('twoFactor.regenerate')}</button></div>
    {/if}
  {/if}
</section>

<style>
  h3 {
    margin: 4px 0 0;
    font-size: 1rem;
  }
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
</style>
