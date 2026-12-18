<script lang="ts">
  import { onMount } from 'svelte';
  import { ROLES, type ApiTokenInfo, type CreatedApiToken, type Role } from '../../../../shared/api.ts';
  import { API_TOKEN } from '../../../../shared/forms.ts';
  import { api } from '../../lib/api';
  import { confirmAction } from '../../lib/confirm.svelte';
  import { formatDate, formatTimeAgo, t } from '../../lib/i18n.svelte';
  import { can, session } from '../../lib/session.svelte';
  import { orToast, toast, toastError } from '../../lib/toast.svelte';
  import EmptyState from '../EmptyState.svelte';
  import { API_DOCS } from './links';

  /** The select's value for "no expiry". */
  const NEVER = 0;

  let mine = $state<ApiTokenInfo[]>([]);
  let all = $state<ApiTokenInfo[]>([]);
  let loaded = $state(false);
  let draft = $state<{ name: string; role: Role; days: number }>({ name: '', role: 'viewer', days: API_TOKEN.defaultExpiryDays });
  let sending = $state(false);
  let created = $state<CreatedApiToken | null>(null);
  let input = $state<HTMLInputElement | null>(null);

  const isAdmin = $derived(can('admin'));
  /** A token can't have more rights than its owner. */
  const roles = $derived(ROLES.filter((r) => can(r)));
  const others = $derived(all.filter((tk) => tk.username !== session.user?.username));

  async function load() {
    mine = await orToast(api<ApiTokenInfo[]>('/api/tokens'), []);
    loaded = true;
    if (isAdmin) all = await orToast(api<ApiTokenInfo[]>('/api/tokens/all'), []);
  }
  onMount(load);

  async function create(event: SubmitEvent) {
    event.preventDefault();
    sending = true;
    try {
      created = await api<CreatedApiToken>('/api/tokens', {
        body: { name: draft.name.trim(), role: draft.role, days: draft.days === NEVER ? null : draft.days },
      });
      draft.name = '';
      load();
    } catch (err) {
      toastError(err);
    } finally {
      sending = false;
    }
  }

  async function copy() {
    if (!created) return;
    try {
      await navigator.clipboard.writeText(created.token);
      toast(t('tokens.copied'), 'success');
    } catch {
      // No clipboard API outside secure contexts (plain HTTP): select it for a manual copy.
      input?.select();
      toast(t('tokens.copyManually'), 'info');
    }
  }

  async function revoke(tk: ApiTokenInfo) {
    const ok = await confirmAction({
      title: t('tokens.confirmRevokeTitle', { name: tk.name }),
      message: t('tokens.confirmRevoke'),
      confirmLabel: t('users.revoke'),
      danger: true,
    });
    if (!ok) return;
    try {
      await api(`/api/tokens/${tk.id}`, { method: 'DELETE' });
      if (created?.info.id === tk.id) created = null;
      load();
    } catch (err) {
      toastError(err);
    }
  }

  const expired = (tk: ApiTokenInfo) => tk.expiresAt !== null && tk.expiresAt <= Date.now();
  const daysLabel = (days: number) => (days === NEVER ? t('tokens.noExpiry') : t('users.days', { count: days }));
</script>

{#snippet tokenRow(tk: ApiTokenInfo, showOwner: boolean)}
  <tr>
    <td>
      {tk.name}
      <span class="badge plain">{t(`role.${tk.role}`)}</span>
      {#if expired(tk)}<span class="badge plain tone-danger">{t('tokens.expired')}</span>{/if}
      <div class="muted small">
        <span class="mono">{tk.hint}…</span> ·
        {#if showOwner}{tk.username} ·{/if}
        {t('tokens.created', { when: formatTimeAgo(tk.createdAt) })} ·
        {tk.expiresAt === null ? t('tokens.neverExpires') : t('users.expiresAt', { date: formatDate(tk.expiresAt) })}
      </div>
    </td>
    <td class="muted small" title={tk.lastUsedIp ?? undefined}>
      {tk.lastUsedAt ? t('tokens.lastUsed', { when: formatTimeAgo(tk.lastUsedAt) }) : t('tokens.neverUsed')}
    </td>
    <td class="actions"><button class="small danger" onclick={() => revoke(tk)}>{t('users.revoke')}</button></td>
  </tr>
{/snippet}

<section class="card stack">
  <header style="margin:0"><h2>{t('tokens.title')}</h2></header>
  <p class="muted small" style="margin:0">{t('tokens.hint')}</p>
  <form class="row" onsubmit={create}>
    <label class="field grow">
      {t('common.name')}
      <input bind:value={draft.name} required maxlength={API_TOKEN.name.maxLength} placeholder={t('tokens.namePlaceholder')} />
    </label>
    <label class="field">
      {t('users.role')}
      <select bind:value={draft.role}>
        {#each roles as r}<option value={r}>{t(`role.${r}`)}</option>{/each}
      </select>
    </label>
    <label class="field">
      {t('users.expiresIn')}
      <select bind:value={draft.days}>
        {#each [...API_TOKEN.expiryDays, NEVER] as d}<option value={d}>{daysLabel(d)}</option>{/each}
      </select>
    </label>
    <button class="primary" disabled={sending || !draft.name.trim()}>{sending ? t('login.pleaseWait') : t('tokens.create')}</button>
  </form>
  {#if created}
    <div class="alert info stack">
      <strong>{t('tokens.ready', { name: created.info.name })}</strong>
      <div class="row">
        <input class="mono" readonly value={created.token} bind:this={input} onfocus={(e) => e.currentTarget.select()} aria-label={t('tokens.token')} />
        <button class="small" onclick={copy}>{t('users.copy')}</button>
        <button class="small ghost" onclick={() => (created = null)}>{t('common.close')}</button>
      </div>
      <span class="small">{t('tokens.shownOnce')}</span>
    </div>
  {/if}
  {#if mine.length}
    <table class="stacked">
      <tbody>
        {#each mine as tk (tk.id)}{@render tokenRow(tk, false)}{/each}
      </tbody>
    </table>
  {:else if loaded && !created}
    <EmptyState compact icon="key" title={t('tokens.none')} text={t('tokens.noneHint')} />
  {/if}
  <p class="muted small" style="margin:0">
    {t('tokens.usage')}
    <a class="tap" href={API_DOCS} target="_blank" rel="noreferrer">{t('tokens.apiDocs')} <span aria-hidden="true">↗</span></a>
  </p>
</section>

{#if isAdmin}
  <section class="card stack">
    <header style="margin:0"><h2>{t('tokens.allTitle')}</h2></header>
    <p class="muted small" style="margin:0">{t('tokens.allHint')}</p>
    {#if others.length}
      <table class="stacked">
        <tbody>
          {#each others as tk (tk.id)}{@render tokenRow(tk, true)}{/each}
        </tbody>
      </table>
    {:else}
      <p class="muted small" style="margin:0">{t('tokens.noneOthers')}</p>
    {/if}
  </section>
{/if}

<style>
  form {
    align-items: flex-end;
  }
  .grow {
    flex: 1 1 180px;
  }
  .alert input {
    flex: 1 1 180px;
    min-width: 0;
  }
  .actions {
    text-align: right;
    white-space: nowrap;
  }
</style>
