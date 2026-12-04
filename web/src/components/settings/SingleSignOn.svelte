<script lang="ts">
  import { onMount } from 'svelte';
  import type { OidcIdentityInfo, TwoFactorStatus } from '../../../../shared/api.ts';
  import { api } from '../../lib/api';
  import { confirmAction } from '../../lib/confirm.svelte';
  import { formatDate, formatTimeAgo, t } from '../../lib/i18n.svelte';
  import { session } from '../../lib/session.svelte';
  import { orToast, toast, toastError } from '../../lib/toast.svelte';

  /** Accounts at the OIDC provider linked to this one: signing in with them, linking and unlinking. */
  let identities = $state<OidcIdentityInfo[] | null>(null);
  let hasPassword = $state(true);
  let linking = $state(false);
  let password = $state('');
  let busy = $state(false);

  const label = $derived(session.oidc ?? 'SSO');

  async function load() {
    const [list, status] = await Promise.all([
      orToast(api<OidcIdentityInfo[]>('/api/auth/oidc/identities'), []),
      orToast(api<TwoFactorStatus>('/api/auth/2fa'), null),
    ]);
    identities = list;
    hasPassword = status?.password ?? true;
  }
  onMount(load);

  async function link(event: SubmitEvent) {
    event.preventDefault();
    busy = true;
    try {
      const { url } = await api<{ url: string }>('/api/auth/oidc/link', { body: hasPassword ? { password } : {} });
      location.href = url;
    } catch (err) {
      toastError(err);
      busy = false;
    }
  }

  async function unlink(identity: OidcIdentityInfo) {
    const ok = await confirmAction({
      title: t('sso.confirmUnlinkTitle', { label }),
      message: t('sso.confirmUnlink', { label }),
      confirmLabel: t('sso.unlink'),
      danger: true,
    });
    if (!ok) return;
    try {
      await api(`/api/auth/oidc/identities/${identity.id}`, { method: 'DELETE' });
      toast(t('sso.unlinked', { label }), 'success');
      await load();
    } catch (err) {
      toastError(err);
    }
  }
</script>

<section class="card stack">
  <header style="margin:0">
    <h2>{t('sso.title')}</h2>
    {#if identities?.length}<span class="badge tone-ok">{t('sso.linkedBadge')}</span>{/if}
  </header>
  <p class="muted small" style="margin:0">{t('sso.intro', { label })}</p>

  {#if identities === null}
    <p class="muted">{t('common.loading')}</p>
  {:else if identities.length}
    <table class="stacked">
      <tbody>
        {#each identities as identity (identity.id)}
          <tr>
            <td>
              <strong>{identity.email ?? label}</strong>
              <div class="muted small">
                {identity.issuer} · {t('settings.since', { date: formatDate(identity.createdAt, { dateStyle: 'medium' }) })}
                {#if identity.lastUsedAt}· {t('passkeys.lastUsed', { when: formatTimeAgo(identity.lastUsedAt) })}{/if}
              </div>
            </td>
            <td class="actions"><button class="small danger" onclick={() => unlink(identity)}>{t('sso.unlink')}</button></td>
          </tr>
        {/each}
      </tbody>
    </table>
  {:else if linking}
    <form class="stack" onsubmit={link}>
      {#if hasPassword}
        <label class="field">
          {t('settings.currentPassword')}
          <input type="password" bind:value={password} autocomplete="current-password" required />
        </label>
      {:else}
        <p class="muted small" style="margin:0">{t('twoFactor.noPasswordHint')}</p>
      {/if}
      <div class="row">
        <button class="primary" disabled={busy}>{busy ? t('login.pleaseWait') : t('sso.continue', { label })}</button>
        <button type="button" class="ghost" onclick={() => (linking = false)}>{t('common.cancel')}</button>
      </div>
    </form>
  {:else}
    <div><button class="primary" onclick={() => ((linking = true), (password = ''))}>{t('sso.link', { label })}</button></div>
  {/if}
</section>

<style>
  .actions {
    text-align: right;
    white-space: nowrap;
  }
</style>
