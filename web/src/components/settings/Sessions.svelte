<script lang="ts">
  import { onMount } from 'svelte';
  import type { SessionInfo } from '../../../../shared/api.ts';
  import { api } from '../../lib/api';
  import { confirmAction } from '../../lib/confirm.svelte';
  import { deviceName } from '../../lib/devices';
  import { formatDate, formatTimeAgo, t } from '../../lib/i18n.svelte';
  import { orToast, toast, toastError } from '../../lib/toast.svelte';

  let sessions = $state<SessionInfo[]>([]);

  const load = async () => (sessions = await orToast(api<SessionInfo[]>('/api/auth/sessions'), []));
  onMount(load);

  async function revoke(s: SessionInfo) {
    const ok = await confirmAction({
      title: t('settings.confirmSignOut'),
      message: t('settings.confirmSignOutText', { device: deviceName(s.userAgent) }),
      confirmLabel: t('settings.signOut'),
      danger: true,
    });
    if (!ok) return;
    try {
      await api(`/api/auth/sessions/${s.id}`, { method: 'DELETE' });
      load();
    } catch (err) {
      toastError(err);
    }
  }

  async function revokeOthers() {
    const ok = await confirmAction({
      title: t('settings.confirmSignOutOthers'),
      message: t('settings.confirmSignOutOthersText'),
      confirmLabel: t('settings.signOut'),
      danger: true,
    });
    if (!ok) return;
    try {
      await api('/api/auth/sessions/revoke-others', { method: 'POST' });
      toast(t('settings.othersSignedOut'), 'success');
      load();
    } catch (err) {
      toastError(err);
    }
  }

  const when = (at: number) => (at ? formatDate(at) : '—');
</script>

<section class="card stack">
  <header style="margin:0">
    <h2>{t('settings.sessions')}</h2>
    <button class="small" onclick={revokeOthers} disabled={sessions.length < 2}>{t('settings.signOutOthers')}</button>
  </header>
  <table class="stacked">
    <tbody>
      {#each sessions as s (s.id)}
        <tr>
          <td>
            {deviceName(s.userAgent)}
            {#if s.current}<span class="badge plain tone-ok">{t('settings.thisDevice')}</span>{/if}
            <div class="muted small">{s.ip ?? t('settings.unknownIp')} · {t('settings.signedIn', { when: when(s.createdAt) })}</div>
          </td>
          <td class="muted small" title={when(s.lastSeenAt)}>{t('settings.active', { when: formatTimeAgo(s.lastSeenAt) })}</td>
          <td style="text-align:right">
            {#if !s.current}<button class="small danger" onclick={() => revoke(s)}>{t('settings.signOut')}</button>{/if}
          </td>
        </tr>
      {/each}
    </tbody>
  </table>
</section>
