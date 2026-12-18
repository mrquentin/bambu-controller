<script lang="ts">
  import { onMount } from 'svelte';
  import { ROLES, type CreatedAccountLink, type Role, type SessionUser, type UserInfo } from '../../../../shared/api.ts';
  import { ACCOUNT, ACCOUNT_LINK } from '../../../../shared/forms.ts';
  import { api } from '../../lib/api';
  import { confirmAction } from '../../lib/confirm.svelte';
  import { formatDate, formatTimeAgo, i18n, t } from '../../lib/i18n.svelte';
  import { session } from '../../lib/session.svelte';
  import { orToast, toast, toastError } from '../../lib/toast.svelte';
  import IconButton from '../IconButton.svelte';
  import LinkReveal from './LinkReveal.svelte';
  import RowMenu from './RowMenu.svelte';

  let { user }: { user: SessionUser } = $props();

  let users = $state<UserInfo[]>([]);
  let newUser = $state<{ username: string; password: string; role: Role; email: string }>({
    username: '',
    password: '',
    role: 'operator',
    email: '',
  });
  let created = $state<CreatedAccountLink | null>(null);
  /** The user whose address is being edited, and the draft. */
  let editing = $state<{ id: number; email: string } | null>(null);

  const load = async () => (users = await orToast(api<UserInfo[]>('/api/users'), []));
  onMount(load);

  async function changeRole(u: UserInfo, role: Role) {
    try {
      await api(`/api/users/${u.id}/role`, { method: 'PUT', body: { role } });
      toast(t('users.roleChanged', { name: u.username, role: t(`role.${role}`) }), 'success');
    } catch (err) {
      toastError(err);
    }
    load();
  }

  /** Setting the account's role again gives back the access its identity provider's groups withdrew. */
  async function restoreAccess(u: UserInfo) {
    try {
      await api(`/api/users/${u.id}/role`, { method: 'PUT', body: { role: u.role } });
      toast(t('users.accessRestored', { name: u.username }), 'success');
    } catch (err) {
      toastError(err);
    }
    load();
  }

  async function createReset(u: UserInfo, send: boolean) {
    const ok = await confirmAction({
      title: send ? t('users.confirmEmailResetTitle', { name: u.username }) : t('users.confirmResetTitle', { name: u.username }),
      message: send
        ? t('users.confirmEmailReset', { email: u.email ?? '', hours: ACCOUNT_LINK.resetHours })
        : t('users.confirmReset', { hours: ACCOUNT_LINK.resetHours }),
      confirmLabel: send ? t('users.sendEmail') : t('users.createLink'),
    });
    if (!ok) return;
    try {
      created = await api<CreatedAccountLink>(`/api/users/${u.id}/reset-link`, { body: { send, locale: i18n.locale } });
      if (send) toast(t('users.emailSent', { email: u.email ?? '' }), 'success');
    } catch (err) {
      toastError(err);
    }
  }

  async function saveEmail(event: SubmitEvent, u: UserInfo) {
    event.preventDefault();
    if (!editing) return;
    try {
      await api(`/api/users/${u.id}/email`, { method: 'PUT', body: { email: editing.email.trim() || null } });
      editing = null;
      load();
    } catch (err) {
      toastError(err);
    }
  }

  async function resetTwoFactor(u: UserInfo) {
    const ok = await confirmAction({
      title: t('users.confirmReset2faTitle', { name: u.username }),
      message: t('users.confirmReset2fa'),
      confirmLabel: t('users.reset2fa'),
      danger: true,
    });
    if (!ok) return;
    try {
      await api(`/api/users/${u.id}/2fa`, { method: 'DELETE' });
      toast(t('users.twoFactorReset', { name: u.username }), 'success');
      load();
    } catch (err) {
      toastError(err);
    }
  }

  async function remove(u: UserInfo) {
    const ok = await confirmAction({
      title: t('settings.confirmDeleteUserTitle', { name: u.username }),
      message: t('settings.confirmDeleteUser'),
      confirmLabel: t('common.delete'),
      danger: true,
    });
    if (!ok) return;
    try {
      await api(`/api/users/${u.id}`, { method: 'DELETE' });
      if (created?.link.username === u.username) created = null;
      load();
    } catch (err) {
      toastError(err);
    }
  }

  /** Less common actions, in the row's "more" menu; deleting comes last. */
  function rowActions(u: UserInfo) {
    return [
      ...(session.mail && u.email ? [{ label: t('users.emailReset'), onclick: () => createReset(u, true) }] : []),
      { label: t('users.resetLink'), onclick: () => createReset(u, false) },
      ...(u.twoFactor || u.passkeys ? [{ label: t('users.reset2fa'), onclick: () => resetTwoFactor(u) }] : []),
      { label: t('common.delete'), onclick: () => remove(u), danger: true },
    ];
  }

  async function add(event: SubmitEvent) {
    event.preventDefault();
    try {
      await api('/api/users', { body: { ...newUser, email: newUser.email.trim() || null } });
      toast(t('settings.userCreated', { name: newUser.username }), 'success');
      newUser = { username: '', password: '', role: newUser.role, email: '' };
      load();
    } catch (err) {
      toastError(err);
    }
  }
</script>

<section class="card stack">
  <header style="margin:0">
    <h2>{t('settings.users')}</h2>
    <a class="btn small" href="#/settings/invitations">{t('users.invite')}</a>
  </header>
  <table class="stacked">
    <tbody>
      {#each users as u (u.id)}
        <tr>
          <td>
            {u.username} {#if u.id === user.id}<span class="muted small">{t('settings.you')}</span>{/if}
            {#if u.twoFactor}<span class="badge plain tone-ok" title={t('twoFactor.title')}>{t('users.twoFactorBadge')}</span>{/if}
            {#if u.passkeys}<span class="badge plain tone-ok" title={t('passkeys.title')}>{t('users.passkeysBadge', { count: u.passkeys })}</span>{/if}
            {#if u.sso}<span class="badge plain" title={t('sso.title')}>{t('users.ssoBadge')}</span>{/if}
            {#if u.twoFactorMissing}<span class="badge plain tone-warn" title={t('users.twoFactorMissingHint')}>{t('users.twoFactorMissing')}</span>{/if}
            {#if u.accessRevoked}<span class="badge plain tone-warn" title={t('users.accessRevokedHint')}>{t('users.accessRevoked')}</span>{/if}
            {#if editing?.id === u.id}
              <form class="row email-edit" onsubmit={(e) => saveEmail(e, u)}>
                <input
                  type="email"
                  bind:value={editing.email}
                  maxlength={ACCOUNT.email.maxLength}
                  placeholder={t('users.noEmail')}
                  aria-label={t('users.emailOf', { name: u.username })}
                />
                <button class="small primary">{t('common.save')}</button>
                <button type="button" class="small ghost" onclick={() => (editing = null)}>{t('common.cancel')}</button>
              </form>
            {:else}
              <div class="small email">
                <span class:muted={!u.email}>{u.email ?? t('users.noEmail')}</span>
                {#if u.id !== user.id}
                  <IconButton
                    icon="pencil"
                    size="small"
                    variant="ghost"
                    class="edit"
                    label={t('users.editEmailOf', { name: u.username })}
                    onclick={() => (editing = { id: u.id, email: u.email ?? '' })}
                  />
                {/if}
              </div>
            {/if}
            <div class="muted small">
              {t('settings.since', { date: formatDate(u.createdAt, { dateStyle: 'medium' }) })} ·
              {u.lastSeenAt ? t('settings.active', { when: formatTimeAgo(u.lastSeenAt) }) : t('users.signedOut')}
            </div>
          </td>
          <td>
            {#if u.id === user.id}
              <span class="badge plain">{t(`role.${u.role}`)}</span>
            {:else}
              <select value={u.role} aria-label={t('users.roleOf', { name: u.username })} onchange={(e) => changeRole(u, e.currentTarget.value as Role)}>
                {#each ROLES as r}<option value={r}>{t(`role.${r}`)}</option>{/each}
              </select>
            {/if}
          </td>
          <td class="actions">
            {#if u.id !== user.id}
              {#if u.accessRevoked}<button class="small" onclick={() => restoreAccess(u)}>{t('users.restoreAccess')}</button>{/if}
              <RowMenu label={t('settings.moreFor', { name: u.username })} items={rowActions(u)} />
            {/if}
          </td>
        </tr>
      {/each}
    </tbody>
  </table>
  {#if created}<LinkReveal {created} onClose={() => (created = null)} />{/if}
  <dl class="roles small">
    {#each ROLES as r}
      <dt>{t(`role.${r}`)}</dt>
      <dd class="muted">{t(`role.${r}.description`)}</dd>
    {/each}
  </dl>
</section>

<section class="card stack">
  <header style="margin:0"><h2>{t('users.addDirectly')}</h2></header>
  <form class="row" onsubmit={add}>
    <input placeholder={t('common.username')} aria-label={t('common.username')} bind:value={newUser.username} required minlength={ACCOUNT.username.minLength} maxlength={ACCOUNT.username.maxLength} autocomplete="off" />
    <input type="password" placeholder={t('common.password')} aria-label={t('common.password')} bind:value={newUser.password} required minlength={ACCOUNT.password.minLength} maxlength={ACCOUNT.password.maxLength} autocomplete="new-password" />
    <input type="email" placeholder={t('link.emailOptional')} aria-label={t('link.emailOptional')} bind:value={newUser.email} maxlength={ACCOUNT.email.maxLength} autocomplete="off" />
    <select bind:value={newUser.role} aria-label={t('users.role')}>
      {#each ROLES as r}<option value={r}>{t(`role.${r}`)}</option>{/each}
    </select>
    <button>{t('settings.addUser')}</button>
  </form>
  <p class="muted small" style="margin:0">{t('auth.passwordHint')} {t('users.addDirectlyHint')}</p>
</section>

<style>
  .actions {
    text-align: right;
    white-space: nowrap;
  }
  .actions > :global(*) {
    vertical-align: middle;
  }
  form > input {
    flex: 1 1 160px;
  }
  .email-edit {
    margin: 4px 0;
    flex-wrap: nowrap;
  }
  .email-edit input {
    min-width: 0;
    flex: 1;
  }
  .email {
    display: flex;
    align-items: center;
    gap: 2px;
    min-height: 32px;
    overflow-wrap: anywhere;
  }
  .roles {
    display: grid;
    grid-template-columns: max-content 1fr;
    gap: 4px 12px;
    margin: 0;
  }
  .roles dt {
    font-weight: 600;
  }
  .roles dd {
    margin: 0;
  }
</style>
