<script lang="ts">
  import { onMount } from 'svelte';
  import { ROLES, type AccountLinkInfo, type CreatedAccountLink, type Role } from '../../../../shared/api.ts';
  import { ACCOUNT, ACCOUNT_LINK } from '../../../../shared/forms.ts';
  import { api } from '../../lib/api';
  import { confirmAction } from '../../lib/confirm.svelte';
  import { formatDate, formatTimeAgo, i18n, t } from '../../lib/i18n.svelte';
  import { session } from '../../lib/session.svelte';
  import { orToast, toast, toastError } from '../../lib/toast.svelte';
  import EmptyState from '../EmptyState.svelte';
  import LinkReveal from './LinkReveal.svelte';

  let links = $state<AccountLinkInfo[]>([]);
  let invite = $state<{ role: Role; hours: number; note: string; email: string }>({
    role: 'operator',
    hours: ACCOUNT_LINK.defaultInviteHours,
    note: '',
    email: '',
  });
  let sending = $state(false);
  let created = $state<CreatedAccountLink | null>(null);

  const load = async () => (links = await orToast(api<AccountLinkInfo[]>('/api/account-links'), []));
  onMount(load);

  const hoursLabel = (hours: number) =>
    hours % 24 === 0 ? t('users.days', { count: hours / 24 }) : t('users.hours', { count: hours });

  async function create(event: SubmitEvent) {
    event.preventDefault();
    sending = true;
    try {
      const email = invite.email.trim();
      created = await api<CreatedAccountLink>('/api/account-links', {
        body: {
          role: invite.role,
          hours: invite.hours,
          ...(invite.note.trim() ? { note: invite.note.trim() } : {}),
          ...(email ? { email, locale: i18n.locale } : {}),
        },
      });
      if (created.emailedTo) toast(t('users.emailSent', { email: created.emailedTo }), 'success');
      invite.note = '';
      invite.email = '';
      load();
    } catch (err) {
      toastError(err);
    } finally {
      sending = false;
    }
  }

  async function revoke(l: AccountLinkInfo) {
    const ok = await confirmAction({
      title: t('users.confirmRevokeTitle'),
      message: t('users.confirmRevoke'),
      confirmLabel: t('users.revoke'),
      danger: true,
    });
    if (!ok) return;
    try {
      await api(`/api/account-links/${l.id}`, { method: 'DELETE' });
      if (created?.link.id === l.id) created = null;
      load();
    } catch (err) {
      toastError(err);
    }
  }
</script>

<section class="card stack">
  <header style="margin:0"><h2>{t('users.invite')}</h2></header>
  <p class="muted small" style="margin:0">{t('users.inviteHint')}</p>
  <form class="row" onsubmit={create}>
    <label class="field">
      {t('users.role')}
      <select bind:value={invite.role}>
        {#each ROLES as r}<option value={r}>{t(`role.${r}`)}</option>{/each}
      </select>
    </label>
    <label class="field">
      {t('users.expiresIn')}
      <select bind:value={invite.hours}>
        {#each ACCOUNT_LINK.inviteHours as h}<option value={h}>{hoursLabel(h)}</option>{/each}
      </select>
    </label>
    {#if session.mail}
      <label class="field grow">
        {t('users.sendTo')}
        <input type="email" bind:value={invite.email} maxlength={ACCOUNT.email.maxLength} placeholder={t('users.sendToPlaceholder')} />
      </label>
    {/if}
    <label class="field grow">
      {t('users.note')}
      <input bind:value={invite.note} maxlength={ACCOUNT_LINK.note.maxLength} placeholder={t('users.notePlaceholder')} />
    </label>
    <button class="primary" disabled={sending}>
      {sending ? t('login.pleaseWait') : invite.email.trim() ? t('users.sendInvite') : t('users.createInvite')}
    </button>
  </form>
  {#if created}<LinkReveal {created} onClose={() => (created = null)} />{/if}
</section>

<section class="card stack">
  <header style="margin:0"><h2>{t('users.pending')}</h2></header>
  {#if links.length}
    <table class="stacked">
      <tbody>
        {#each links as l (l.id)}
          <tr>
            <td>
              {l.kind === 'invite' ? t('users.pendingInvite', { role: t(`role.${l.role!}`) }) : t('users.pendingReset', { name: l.username ?? '?' })}
              {#if l.email}<span class="muted">· {l.email}</span>{/if}
              {#if l.note}<span class="muted">· {l.note}</span>{/if}
              <div class="muted small">
                {l.createdBy ? t('users.createdBy', { name: l.createdBy, when: formatTimeAgo(l.createdAt) }) : t('users.requestedByUser', { when: formatTimeAgo(l.createdAt) })} ·
                {t('users.expiresAt', { date: formatDate(l.expiresAt) })}
              </div>
            </td>
            <td class="actions"><button class="small danger" onclick={() => revoke(l)}>{t('users.revoke')}</button></td>
          </tr>
        {/each}
      </tbody>
    </table>
  {:else}
    <EmptyState compact icon="info" title={t('users.noPending')} text={t('users.noPendingHint')} />
  {/if}
</section>

<style>
  form {
    align-items: flex-end;
  }
  .grow {
    flex: 1 1 180px;
  }
  .actions {
    text-align: right;
    white-space: nowrap;
  }
</style>
