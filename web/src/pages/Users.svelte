<script lang="ts">
  import { onMount } from 'svelte';
  import { ROLES, type AccountLinkInfo, type CreatedAccountLink, type Role, type SessionUser, type UserInfo } from '../../../shared/api.ts';
  import { ACCOUNT, ACCOUNT_LINK } from '../../../shared/forms.ts';
  import { api } from '../lib/api';
  import { confirmAction } from '../lib/confirm.svelte';
  import { formatDate, formatTimeAgo, t } from '../lib/i18n.svelte';
  import { orToast, toast, toastError } from '../lib/toast.svelte';

  let { user }: { user: SessionUser } = $props();

  let users = $state<UserInfo[]>([]);
  let links = $state<AccountLinkInfo[]>([]);
  let invite = $state<{ role: Role; hours: number; note: string }>({ role: 'operator', hours: ACCOUNT_LINK.defaultInviteHours, note: '' });
  let newUser = $state<{ username: string; password: string; role: Role }>({ username: '', password: '', role: 'operator' });
  /** The link just created: its token is only available now. */
  let created = $state<CreatedAccountLink | null>(null);
  let linkInput = $state<HTMLInputElement | null>(null);

  const loadUsers = async () => (users = await orToast(api<UserInfo[]>('/api/users'), []));
  const loadLinks = async () => (links = await orToast(api<AccountLinkInfo[]>('/api/account-links'), []));

  onMount(() => {
    loadUsers();
    loadLinks();
  });

  const linkUrl = (token: string) => `${location.origin}/#/link/${token}`;

  function hoursLabel(hours: number) {
    return hours % 24 === 0 ? t('users.days', { count: hours / 24 }) : t('users.hours', { count: hours });
  }

  async function createInvite(event: SubmitEvent) {
    event.preventDefault();
    try {
      created = await api<CreatedAccountLink>('/api/account-links', {
        body: { role: invite.role, hours: invite.hours, ...(invite.note.trim() ? { note: invite.note.trim() } : {}) },
      });
      invite.note = '';
      loadLinks();
    } catch (err) {
      toastError(err);
    }
  }

  async function createReset(u: UserInfo) {
    const ok = await confirmAction({
      title: t('users.confirmResetTitle', { name: u.username }),
      message: t('users.confirmReset', { hours: ACCOUNT_LINK.resetHours }),
      confirmLabel: t('users.createLink'),
    });
    if (!ok) return;
    try {
      created = await api<CreatedAccountLink>(`/api/users/${u.id}/reset-link`, { method: 'POST' });
      loadLinks();
    } catch (err) {
      toastError(err);
    }
  }

  async function copyLink() {
    if (!created) return;
    try {
      await navigator.clipboard.writeText(linkUrl(created.token));
      toast(t('users.copied'), 'success');
    } catch {
      // No clipboard API outside secure contexts (plain HTTP): select it for a manual copy.
      linkInput?.select();
      toast(t('users.copyManually'), 'info');
    }
  }

  async function revokeLink(l: AccountLinkInfo) {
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
      loadLinks();
    } catch (err) {
      toastError(err);
    }
  }

  async function changeRole(u: UserInfo, role: Role) {
    try {
      await api(`/api/users/${u.id}/role`, { method: 'PUT', body: { role } });
      toast(t('users.roleChanged', { name: u.username, role: t(`role.${role}`) }), 'success');
    } catch (err) {
      toastError(err);
    }
    loadUsers();
  }

  async function removeUser(u: UserInfo) {
    const ok = await confirmAction({
      title: t('settings.confirmDeleteUserTitle', { name: u.username }),
      message: t('settings.confirmDeleteUser'),
      confirmLabel: t('common.delete'),
      danger: true,
    });
    if (!ok) return;
    try {
      await api(`/api/users/${u.id}`, { method: 'DELETE' });
      loadUsers();
      loadLinks();
    } catch (err) {
      toastError(err);
    }
  }

  async function addUser(event: SubmitEvent) {
    event.preventDefault();
    try {
      await api('/api/users', { body: newUser });
      toast(t('settings.userCreated', { name: newUser.username }), 'success');
      newUser = { username: '', password: '', role: newUser.role };
      loadUsers();
    } catch (err) {
      toastError(err);
    }
  }
</script>

<div class="container stack narrow">
  <div class="row">
    <div class="stack" style="gap:0">
      <nav class="crumbs" aria-label={t('common.breadcrumb')}><a href="#/">{t('nav.printers')}</a><span>›</span></nav>
      <h1>{t('nav.users')}</h1>
    </div>
  </div>

  <section class="card stack">
    <header style="margin:0"><h2>{t('settings.users')}</h2></header>
    <table class="stacked">
      <tbody>
        {#each users as u (u.id)}
          <tr>
            <td>
              {u.username} {#if u.id === user.id}<span class="muted small">{t('settings.you')}</span>{/if}
              <div class="muted small">
                {t('settings.since', { date: formatDate(u.createdAt, { dateStyle: 'medium' }) })} ·
                {u.lastSeenAt ? t('settings.active', { when: formatTimeAgo(u.lastSeenAt) }) : t('users.signedOut')}
              </div>
            </td>
            <td>
              {#if u.id === user.id}
                <span class="badge plain">{t(`role.${u.role}`)}</span>
              {:else}
                <select
                  value={u.role}
                  aria-label={t('users.roleOf', { name: u.username })}
                  onchange={(e) => changeRole(u, e.currentTarget.value as Role)}
                >
                  {#each ROLES as r}<option value={r}>{t(`role.${r}`)}</option>{/each}
                </select>
              {/if}
            </td>
            <td class="actions">
              {#if u.id !== user.id}
                <button class="small" onclick={() => createReset(u)}>{t('users.resetLink')}</button>
                <button class="small danger" onclick={() => removeUser(u)}>{t('common.delete')}</button>
              {/if}
            </td>
          </tr>
        {/each}
      </tbody>
    </table>
    <dl class="roles small">
      {#each ROLES as r}
        <dt>{t(`role.${r}`)}</dt>
        <dd class="muted">{t(`role.${r}.description`)}</dd>
      {/each}
    </dl>
  </section>

  <section class="card stack">
    <header style="margin:0"><h2>{t('users.invite')}</h2></header>
    <p class="muted small" style="margin:0">{t('users.inviteHint')}</p>
    <form class="row" onsubmit={createInvite}>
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
      <label class="field grow">
        {t('users.note')}
        <input bind:value={invite.note} maxlength={ACCOUNT_LINK.note.maxLength} placeholder={t('users.notePlaceholder')} />
      </label>
      <button class="primary">{t('users.createInvite')}</button>
    </form>

    {#if created}
      <div class="alert info stack created">
        <strong>
          {created.link.kind === 'invite'
            ? t('users.inviteReady', { role: t(`role.${created.link.role!}`) })
            : t('users.resetReady', { name: created.link.username! })}
        </strong>
        <div class="row">
          <input
            class="mono grow"
            readonly
            value={linkUrl(created.token)}
            bind:this={linkInput}
            onfocus={(e) => e.currentTarget.select()}
            aria-label={t('users.link')}
          />
          <button class="small" onclick={copyLink}>{t('users.copy')}</button>
          <button class="small ghost" onclick={() => (created = null)}>{t('common.close')}</button>
        </div>
        <span class="small">{t('users.shownOnce', { date: formatDate(created.link.expiresAt) })}</span>
      </div>
    {/if}

    {#if links.length}
      <h3>{t('users.pending')}</h3>
      <table class="stacked">
        <tbody>
          {#each links as l (l.id)}
            <tr>
              <td>
                {l.kind === 'invite' ? t('users.pendingInvite', { role: t(`role.${l.role!}`) }) : t('users.pendingReset', { name: l.username ?? '?' })}
                {#if l.note}<span class="muted">· {l.note}</span>{/if}
                <div class="muted small">
                  {t('users.createdBy', { name: l.createdBy ?? '—', when: formatTimeAgo(l.createdAt) })} ·
                  {t('users.expiresAt', { date: formatDate(l.expiresAt) })}
                </div>
              </td>
              <td class="actions"><button class="small danger" onclick={() => revokeLink(l)}>{t('users.revoke')}</button></td>
            </tr>
          {/each}
        </tbody>
      </table>
    {/if}
  </section>

  <section class="card stack">
    <header style="margin:0"><h2>{t('users.addDirectly')}</h2></header>
    <form class="row" onsubmit={addUser}>
      <input placeholder={t('common.username')} aria-label={t('common.username')} bind:value={newUser.username} required minlength={ACCOUNT.username.minLength} maxlength={ACCOUNT.username.maxLength} autocomplete="off" />
      <input type="password" placeholder={t('common.password')} aria-label={t('common.password')} bind:value={newUser.password} required minlength={ACCOUNT.password.minLength} maxlength={ACCOUNT.password.maxLength} autocomplete="new-password" />
      <select bind:value={newUser.role} aria-label={t('users.role')}>
        {#each ROLES as r}<option value={r}>{t(`role.${r}`)}</option>{/each}
      </select>
      <button>{t('settings.addUser')}</button>
    </form>
    <p class="muted small" style="margin:0">{t('auth.passwordHint')} {t('users.addDirectlyHint')}</p>
  </section>
</div>

<style>
  .narrow {
    max-width: 820px;
  }
  .actions {
    text-align: right;
    white-space: nowrap;
  }
  .grow {
    flex: 1 1 180px;
  }
  form.row {
    align-items: flex-end;
  }
  form.row > input {
    flex: 1 1 160px;
  }
  h3 {
    margin: 8px 0 0;
    font-size: 1rem;
  }
  .created input {
    min-width: 0;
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
  @media (max-width: 700px) {
    .stacked tr {
      display: grid;
      grid-template-columns: minmax(0, 1fr) auto;
      border-bottom: 1px solid var(--border);
      padding: 6px 0;
    }
    .stacked td {
      border-bottom: none;
      padding: 2px 4px;
    }
    .stacked td:first-child {
      grid-column: 1 / -1;
    }
  }
</style>
