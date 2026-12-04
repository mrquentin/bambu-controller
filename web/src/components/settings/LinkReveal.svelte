<script lang="ts">
  import type { CreatedAccountLink } from '../../../../shared/api.ts';
  import { formatDate, t } from '../../lib/i18n.svelte';
  import { toast } from '../../lib/toast.svelte';

  /** A link just created: its token is only available now, so it is shown once with a copy button. */
  let { created, onClose }: { created: CreatedAccountLink; onClose: () => void } = $props();

  let input = $state<HTMLInputElement | null>(null);
  const url = $derived(`${location.origin}/#/link/${created.token}`);

  async function copy() {
    try {
      await navigator.clipboard.writeText(url);
      toast(t('users.copied'), 'success');
    } catch {
      // No clipboard API outside secure contexts (plain HTTP): select it for a manual copy.
      input?.select();
      toast(t('users.copyManually'), 'info');
    }
  }
</script>

<div class="alert info stack">
  <strong>
    {created.link.kind === 'invite'
      ? t('users.inviteReady', { role: t(`role.${created.link.role!}`) })
      : t('users.resetReady', { name: created.link.username! })}
  </strong>
  <div class="row">
    <input class="mono" readonly value={url} bind:this={input} onfocus={(e) => e.currentTarget.select()} aria-label={t('users.link')} />
    <button class="small" onclick={copy}>{t('users.copy')}</button>
    <button class="small ghost" onclick={onClose}>{t('common.close')}</button>
  </div>
  {#if created.emailedTo}<span class="small">{t('users.alsoEmailed', { email: created.emailedTo })}</span>{/if}
  <span class="small">{t('users.shownOnce', { date: formatDate(created.link.expiresAt) })}</span>
</div>

<style>
  input {
    flex: 1 1 180px;
    min-width: 0;
  }
</style>
