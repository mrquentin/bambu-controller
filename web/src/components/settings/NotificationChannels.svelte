<script lang="ts">
  import { onMount } from 'svelte';
  import {
    CHANNEL_TYPES,
    PUSH_EVENTS,
    type ChannelType,
    type NotificationChannel,
    type NotificationChannelRequest,
    type PushPreferences,
  } from '../../../../shared/api.ts';
  import { CHANNEL, type ChannelField } from '../../../../shared/forms.ts';
  import { api } from '../../lib/api';
  import { confirmAction } from '../../lib/confirm.svelte';
  import { formatTimeAgo, t, type MessageKey } from '../../lib/i18n.svelte';
  import { orToast, toast, toastError } from '../../lib/toast.svelte';
  import EmptyState from '../EmptyState.svelte';
  import IconButton from '../IconButton.svelte';
  import RowMenu from './RowMenu.svelte';
  import SetupHelp from './SetupHelp.svelte';

  /** Admins: server-wide notification channels (ntfy, Gotify, Discord, Telegram, webhook). */
  const DEFAULT_EVENTS: PushPreferences = { finished: true, failed: true, paused: true, hms: true, started: false };

  let channels = $state<NotificationChannel[]>([]);
  let loaded = $state(false);
  /** The form: null = closed; `id` null = a new channel. */
  let draft = $state<(NotificationChannelRequest & { id: number | null }) | null>(null);
  let busy = $state(false);
  let testing = $state<number | null>(null);

  const editing = $derived(draft?.id ? channels.find((c) => c.id === draft!.id) : undefined);
  const fields = $derived<readonly ChannelField[]>(draft ? CHANNEL.fields[draft.type] : []);

  async function load() {
    channels = await orToast(api<NotificationChannel[]>('/api/notification-channels'), channels);
    loaded = true;
  }
  onMount(load);

  /** Empty settings for a type, with the initial values (e.g. ntfy.sh). */
  const blankSettings = (type: ChannelType) => Object.fromEntries(CHANNEL.fields[type].map((f: ChannelField) => [f.key, f.initial ?? '']));

  function startNew() {
    draft = { id: null, name: '', type: 'ntfy', enabled: true, settings: blankSettings('ntfy'), events: { ...DEFAULT_EVENTS } };
  }

  function startEdit(c: NotificationChannel) {
    // Secret settings are never sent back: blank keeps the stored value.
    draft = { id: c.id, name: c.name, type: c.type, enabled: c.enabled, settings: { ...blankSettings(c.type), ...c.settings }, events: { ...c.events } };
    for (const f of CHANNEL.fields[c.type]) if (f.kind === 'secret') draft.settings[f.key] = '';
  }

  function changeType(type: ChannelType) {
    if (!draft) return;
    draft.type = type;
    draft.settings = blankSettings(type);
  }

  /** A stored secret of the channel being edited (same type): blank keeps it. */
  const secretKept = (f: ChannelField) => f.kind === 'secret' && editing?.type === draft?.type && editing?.secretsSet.includes(f.key);

  async function save(event: SubmitEvent) {
    event.preventDefault();
    if (!draft) return;
    busy = true;
    try {
      const { id, ...body } = draft;
      const settings = Object.fromEntries(Object.entries(body.settings).filter(([, v]) => v.trim() !== ''));
      await api(id ? `/api/notification-channels/${id}` : '/api/notification-channels', {
        method: id ? 'PUT' : 'POST',
        body: { ...body, name: body.name.trim(), settings },
      });
      toast(t('channels.saved'), 'success');
      draft = null;
      await load();
    } catch (err) {
      toastError(err);
    } finally {
      busy = false;
    }
  }

  async function sendTest(c: NotificationChannel) {
    testing = c.id;
    try {
      await api(`/api/notification-channels/${c.id}/test`, { method: 'POST' });
      toast(t('channels.testSent'), 'success');
    } catch (err) {
      toastError(err);
    } finally {
      testing = null;
      load();
    }
  }

  async function remove(c: NotificationChannel) {
    const ok = await confirmAction({
      title: t('channels.confirmDeleteTitle', { name: c.name }),
      message: t('channels.confirmDelete'),
      confirmLabel: t('common.delete'),
      danger: true,
    });
    if (!ok) return;
    try {
      await api(`/api/notification-channels/${c.id}`, { method: 'DELETE' });
      if (draft?.id === c.id) draft = null;
      load();
    } catch (err) {
      toastError(err);
    }
  }

  async function toggle(c: NotificationChannel) {
    try {
      await api(`/api/notification-channels/${c.id}`, {
        method: 'PUT',
        body: { name: c.name, type: c.type, enabled: !c.enabled, settings: c.settings, events: c.events },
      });
      load();
    } catch (err) {
      toastError(err);
    }
  }
</script>

<section class="card stack">
  <header style="margin:0">
    <h2>{t('channels.title')}</h2>
    {#if !draft && channels.length}<button class="small primary" onclick={startNew}>{t('channels.add')}</button>{/if}
  </header>
  <p class="muted small" style="margin:0">{t('channels.intro')}</p>

  {#if draft}
    <form class="stack edit" onsubmit={save}>
      <h3>{draft.id ? t('channels.editTitle', { name: editing?.name ?? '' }) : t('channels.newTitle')}</h3>
      <div class="row">
        <label class="field">
          {t('channels.service')}
          <select value={draft.type} onchange={(e) => changeType(e.currentTarget.value as ChannelType)}>
            {#each CHANNEL_TYPES as type}<option value={type}>{t(`channels.type.${type}`)}</option>{/each}
          </select>
        </label>
        <label class="field grow">
          {t('common.name')}
          <input bind:value={draft.name} required maxlength={CHANNEL.name.maxLength} placeholder={t('channels.namePlaceholder')} />
        </label>
      </div>
      <p class="muted small" style="margin:0">{t(`channels.hint.${draft.type}`)}</p>
      {#each fields as f (`${draft.type}-${f.key}`)}
        <label class="field">
          <span>
            {t(`channels.field.${f.key}` as MessageKey)}
            {#if !f.required}<span class="muted small">({t('channels.optional')})</span>{/if}
          </span>
          <input
            type={f.kind === 'secret' ? 'password' : f.kind === 'url' ? 'url' : 'text'}
            class="mono"
            autocomplete="off"
            bind:value={draft.settings[f.key]}
            required={f.required && !secretKept(f)}
            maxlength={f.maxLength}
            placeholder={secretKept(f) ? t('channels.secretKept') : (f.placeholder ?? '')}
          />
        </label>
      {/each}
      <fieldset class="stack">
        <legend class="small muted">{t('channels.events')}</legend>
        <div class="prefs">
          {#each PUSH_EVENTS as event (event)}
            <label class="row pref"><input type="checkbox" bind:checked={draft.events[event]} />{t(`notif.event.${event}`)}</label>
          {/each}
        </div>
      </fieldset>
      <label class="row pref"><input type="checkbox" bind:checked={draft.enabled} />{t('channels.enabled')}</label>
      <div class="row">
        <button class="primary" disabled={busy || !draft.name.trim()}>{busy ? t('login.pleaseWait') : t('common.save')}</button>
        <button type="button" class="ghost" onclick={() => (draft = null)}>{t('common.cancel')}</button>
      </div>
    </form>
  {/if}

  {#if channels.length}
    <table class="stacked">
      <tbody>
        {#each channels as c (c.id)}
          <tr>
            <td>
              {c.name}
              <span class="badge plain">{t(`channels.type.${c.type}`)}</span>
              {#if !c.enabled}<span class="badge plain tone-muted">{t('common.off')}</span>{/if}
              <div class="muted small">
                {t('notif.eventCount', { count: PUSH_EVENTS.filter((e) => c.events[e]).length, total: PUSH_EVENTS.length })} ·
                {c.lastSuccessAt ? t('channels.lastSuccess', { when: formatTimeAgo(c.lastSuccessAt) }) : t('channels.never')}
              </div>
              {#if c.lastError}
                <div class="small error-text">{t('channels.lastError', { when: formatTimeAgo(c.lastErrorAt ?? Date.now()), error: c.lastError })}</div>
              {/if}
            </td>
            <td class="actions">
              <button class="small" onclick={() => sendTest(c)} disabled={testing === c.id}>
                {testing === c.id ? t('login.pleaseWait') : t('channels.test')}
              </button>
              <IconButton icon="pencil" size="small" variant="ghost" label={t('channels.editTitle', { name: c.name })} onclick={() => startEdit(c)} />
              <RowMenu
                label={t('settings.moreFor', { name: c.name })}
                items={[
                  { label: c.enabled ? t('channels.disable') : t('channels.enable'), onclick: () => toggle(c) },
                  { label: t('common.delete'), onclick: () => remove(c), danger: true },
                ]}
              />
            </td>
          </tr>
        {/each}
      </tbody>
    </table>
  {:else if loaded && !draft}
    <EmptyState icon="bell" title={t('channels.none')} text={t('channels.noneHint')}>
      {#snippet action()}<button class="primary" onclick={startNew}>{t('channels.add')}</button>{/snippet}
    </EmptyState>
  {/if}

  <SetupHelp guide="notification-channels">
    <p>{t('channels.setupLinks')}</p>
  </SetupHelp>
</section>

<style>
  .edit {
    border: 1px solid var(--border);
    border-radius: var(--radius-sm);
    padding: 12px;
  }
  .edit h3 {
    margin: 0;
    font-size: 1rem;
  }
  .grow {
    flex: 1 1 200px;
  }
  fieldset {
    border: none;
    margin: 0;
    padding: 0;
  }
  .prefs {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(230px, 1fr));
    gap: 6px 16px;
  }
  .pref {
    flex-wrap: nowrap;
    font-size: 0.9rem;
    cursor: pointer;
  }
  .actions {
    text-align: right;
    white-space: nowrap;
  }
  .actions > :global(*) {
    vertical-align: middle;
  }
  .error-text {
    color: var(--danger-text);
    overflow-wrap: anywhere;
  }
</style>
