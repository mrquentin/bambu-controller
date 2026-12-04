<script lang="ts">
  import { t } from '../../lib/i18n.svelte';
  import { session } from '../../lib/session.svelte';
  import { toast } from '../../lib/toast.svelte';

  /** Recovery codes just created: shown once, to copy or download. */
  let { codes, onClose }: { codes: string[]; onClose: () => void } = $props();

  async function copyCodes() {
    try {
      await navigator.clipboard.writeText(codes.join('\n'));
      toast(t('twoFactor.codesCopied'), 'success');
    } catch {
      toast(t('users.copyManually'), 'info');
    }
  }

  function downloadCodes() {
    const text = `Bambu Controller — ${session.user?.username ?? ''}\n\n${codes.join('\n')}\n`;
    const url = URL.createObjectURL(new Blob([text], { type: 'text/plain' }));
    const a = document.createElement('a');
    a.href = url;
    a.download = 'bambu-controller-recovery-codes.txt';
    a.click();
    URL.revokeObjectURL(url);
  }
</script>

<div class="alert info stack">
  <strong>{t('twoFactor.codesTitle')}</strong>
  <span class="small">{t('twoFactor.codesHint')}</span>
  <ol class="codes mono">
    {#each codes as c}<li>{c}</li>{/each}
  </ol>
  <div class="row">
    <button class="small" onclick={copyCodes}>{t('users.copy')}</button>
    <button class="small" onclick={downloadCodes}>{t('common.download')}</button>
    <button class="small ghost" onclick={onClose}>{t('twoFactor.codesSaved')}</button>
  </div>
</div>

<style>
  .codes {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(150px, 1fr));
    gap: 4px 16px;
    margin: 0;
    padding-left: 24px;
  }
</style>
