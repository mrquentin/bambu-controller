<script lang="ts">
  import { onMount } from 'svelte';
  import type { PasskeyCreationOptions, PasskeyInfo, PasskeyRegistered, TwoFactorStatus } from '../../../../shared/api.ts';
  import { ACCOUNT } from '../../../../shared/forms.ts';
  import { api } from '../../lib/api';
  import { formatDate, formatTimeAgo, t } from '../../lib/i18n.svelte';
  import { orToast, toast, toastError } from '../../lib/toast.svelte';
  import { createPasskey, passkeyCancelled, passkeysSupported, suggestedPasskeyName } from '../../lib/webauthn';
  import EmptyState from '../EmptyState.svelte';
  import RecoveryCodes from './RecoveryCodes.svelte';

  /** `onChange`: after adding or removing a passkey. */
  let { onChange }: { onChange?: () => void } = $props();

  const supported = passkeysSupported();
  let passkeys = $state<PasskeyInfo[] | null>(null);
  let status = $state<TwoFactorStatus | null>(null);
  /** The add form is open. */
  let adding = $state(false);
  let name = $state('');
  let password = $state('');
  let busy = $state(false);
  let codes = $state<string[] | null>(null);
  /** Passkey being renamed, and the draft. */
  let renaming = $state<{ id: number; name: string } | null>(null);
  /** Passkey whose removal waits for the password. */
  let removing = $state<{ id: number; password: string } | null>(null);

  async function load() {
    [passkeys, status] = await Promise.all([
      orToast(api<PasskeyInfo[]>('/api/auth/passkeys'), []),
      orToast(api<TwoFactorStatus>('/api/auth/2fa'), null),
    ]);
  }
  onMount(load);

  function openAdd() {
    adding = true;
    name = suggestedPasskeyName();
    password = '';
  }

  async function add(event: SubmitEvent) {
    event.preventDefault();
    busy = true;
    try {
      const options = await api<PasskeyCreationOptions>('/api/auth/passkeys/options', { body: status?.password ? { password } : {} });
      const passkey = await createPasskey(options);
      const result = await api<PasskeyRegistered>('/api/auth/passkeys', { body: { name: name.trim(), passkey } });
      codes = result.recoveryCodes;
      adding = false;
      password = '';
      toast(t('passkeys.added', { name: result.passkey.name }), 'success');
      await load();
      // With new recovery codes, onChange waits until they are saved: it may take this page away.
      if (!codes) onChange?.();
    } catch (err) {
      if (!passkeyCancelled(err)) toastError(err);
    } finally {
      busy = false;
    }
  }

  async function rename(event: SubmitEvent) {
    event.preventDefault();
    if (!renaming) return;
    try {
      await api(`/api/auth/passkeys/${renaming.id}`, { method: 'PUT', body: { name: renaming.name.trim() } });
      renaming = null;
      await load();
    } catch (err) {
      toastError(err);
    }
  }

  async function remove(event: SubmitEvent, p: PasskeyInfo) {
    event.preventDefault();
    if (!removing) return;
    try {
      await api(`/api/auth/passkeys/${p.id}`, { method: 'DELETE', body: status?.password ? { password: removing.password } : {} });
      removing = null;
      toast(t('passkeys.removed', { name: p.name }), 'success');
      await load();
      onChange?.();
    } catch (err) {
      toastError(err);
    }
  }
</script>

<section class="card stack">
  <header style="margin:0">
    <h2>{t('passkeys.title')}</h2>
    {#if passkeys?.length}<span class="badge tone-ok">{passkeys.length}</span>{/if}
  </header>
  <p class="muted small" style="margin:0">{t('passkeys.intro')}</p>

  {#if codes}<RecoveryCodes {codes} onClose={() => ((codes = null), onChange?.())} />{/if}

  {#if !supported}
    <div class="alert warn">{t('passkeys.unsupported')}</div>
  {/if}

  {#if passkeys === null}
    <p class="muted">{t('common.loading')}</p>
  {:else if passkeys.length}
    <table class="stacked">
      <tbody>
        {#each passkeys as p (p.id)}
          <tr>
            <td>
              {#if renaming?.id === p.id}
                <form class="row rename" onsubmit={rename}>
                  <input bind:value={renaming.name} maxlength={ACCOUNT.passkeyName.maxLength} required aria-label={t('passkeys.name')} />
                  <button class="small primary">{t('common.save')}</button>
                  <button type="button" class="small ghost" onclick={() => (renaming = null)}>{t('common.cancel')}</button>
                </form>
              {:else}
                <strong>{p.name}</strong>
                {#if p.backedUp}<span class="badge plain" title={t('passkeys.syncedHint')}>{t('passkeys.synced')}</span>{/if}
              {/if}
              <div class="muted small">
                {t('settings.since', { date: formatDate(p.createdAt, { dateStyle: 'medium' }) })} ·
                {p.lastUsedAt ? t('passkeys.lastUsed', { when: formatTimeAgo(p.lastUsedAt) }) : t('passkeys.neverUsed')} ·
                {p.rpId}
              </div>
            </td>
            <td class="actions">
              {#if removing?.id === p.id}
                <form class="row remove" onsubmit={(e) => remove(e, p)}>
                  <span class="small">{t('passkeys.confirmRemove')}</span>
                  {#if status?.password}
                    <input
                      type="password"
                      bind:value={removing.password}
                      autocomplete="current-password"
                      required
                      placeholder={t('settings.currentPassword')}
                      aria-label={t('settings.currentPassword')}
                    />
                  {/if}
                  <button class="small danger">{t('passkeys.remove')}</button>
                  <button type="button" class="small ghost" onclick={() => (removing = null)}>{t('common.cancel')}</button>
                </form>
              {:else}
                {#if renaming?.id !== p.id}
                  <button class="small" onclick={() => (renaming = { id: p.id, name: p.name })}>{t('passkeys.rename')}</button>
                {/if}
                <button class="small danger" onclick={() => (removing = { id: p.id, password: '' })}>{t('passkeys.remove')}</button>
              {/if}
            </td>
          </tr>
        {/each}
      </tbody>
    </table>
  {:else if !adding}
    <EmptyState compact icon="key" title={t('passkeys.none')} text={t('passkeys.noneHint')}>
      {#snippet action()}
        {#if supported}<button class="primary" onclick={openAdd}>{t('passkeys.add')}</button>{/if}
      {/snippet}
    </EmptyState>
  {/if}

  {#if supported && passkeys !== null && passkeys.length < ACCOUNT.maxPasskeys}
    {#if adding}
      <form class="stack" onsubmit={add}>
        <label class="field">
          {t('passkeys.name')}
          <input bind:value={name} maxlength={ACCOUNT.passkeyName.maxLength} required placeholder={t('passkeys.namePlaceholder')} />
        </label>
        {#if status?.password}
          <label class="field">
            {t('settings.currentPassword')}
            <input type="password" bind:value={password} autocomplete="current-password" required />
          </label>
        {:else}
          <p class="muted small" style="margin:0">{t('twoFactor.noPasswordHint')}</p>
        {/if}
        <div class="row">
          <button class="primary" disabled={busy}>{busy ? t('login.pleaseWait') : t('passkeys.create')}</button>
          <button type="button" class="ghost" onclick={() => (adding = false)}>{t('common.cancel')}</button>
        </div>
      </form>
    {:else if passkeys.length}
      <div><button class="primary" onclick={openAdd}>{t('passkeys.add')}</button></div>
    {/if}
  {/if}
</section>

<style>
  .actions {
    text-align: right;
    white-space: nowrap;
  }
  .rename {
    flex-wrap: nowrap;
  }
  .remove {
    justify-content: flex-end;
  }
  .remove input {
    width: 180px;
  }
  .rename input {
    min-width: 0;
    flex: 1;
  }
</style>
