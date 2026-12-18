<script lang="ts">
  import type { BackupRestoreResult } from '../../../../shared/api.ts';
  import { BACKUP } from '../../../../shared/forms.ts';
  import { api, apiDownload } from '../../lib/api';
  import { confirmAction } from '../../lib/confirm.svelte';
  import { formatDate, t } from '../../lib/i18n.svelte';
  import { session } from '../../lib/session.svelte';
  import { toast, toastError } from '../../lib/toast.svelte';
  import FileButton from '../FileButton.svelte';
  import SetupHelp from './SetupHelp.svelte';

  const { minLength, maxLength } = BACKUP.passphrase;

  let out = $state({ passphrase: '', confirm: '' });
  let exporting = $state(false);

  async function exportBackup(event: SubmitEvent) {
    event.preventDefault();
    if (out.passphrase !== out.confirm) return toast(t('backup.mismatch'), 'error');
    exporting = true;
    try {
      const name = await apiDownload('/api/backup/export', { passphrase: out.passphrase }, 'bambu-controller-backup.json');
      out = { passphrase: '', confirm: '' };
      toast(t('backup.exported', { name }), 'success');
    } catch (err) {
      toastError(err);
    } finally {
      exporting = false;
    }
  }

  let files = $state<File[] | null>(null);
  const file = $derived(files?.[0] ?? null);
  let passphrase = $state('');
  let importing = $state(false);
  const ready = $derived(!!file && passphrase.length > 0);

  async function importBackup(event: SubmitEvent) {
    event.preventDefault();
    if (!file) return;
    const ok = await confirmAction({
      title: t('backup.confirmTitle'),
      message: t('backup.confirm'),
      confirmLabel: t('backup.restore'),
      danger: true,
    });
    if (!ok) return;
    importing = true;
    try {
      const body = new FormData();
      body.append('passphrase', passphrase);
      body.append('file', file);
      const res = await api<BackupRestoreResult>('/api/backup/import', { body });
      passphrase = '';
      files = null;
      toast(
        t('backup.restored', {
          date: formatDate(res.createdAt),
          printers: res.counts.printers,
          users: res.counts.users,
          jobs: res.counts.printJobs,
        }),
        'success',
      );
      // Every session ended, this one too: back to the sign-in page.
      await session.refresh();
    } catch (err) {
      toastError(err);
    } finally {
      importing = false;
    }
  }
</script>

<section class="card">
  <header><h2>{t('backup.exportTitle')}</h2></header>
  <form class="stack" onsubmit={exportBackup}>
    <p class="muted small" style="margin:0">{t('backup.exportHint')}</p>
    <label class="field">
      {t('backup.passphrase')}
      <input type="password" bind:value={out.passphrase} autocomplete="new-password" minlength={minLength} maxlength={maxLength} required />
    </label>
    <label class="field">
      {t('backup.passphraseConfirm')}
      <input type="password" bind:value={out.confirm} autocomplete="new-password" maxlength={maxLength} required />
    </label>
    <span class="muted small">{t('backup.passphraseHint', { min: minLength })}</span>
    <div><button class="primary" disabled={exporting}>{exporting ? t('login.pleaseWait') : t('backup.download')}</button></div>
  </form>
</section>

<section class="card">
  <header><h2>{t('backup.importTitle')}</h2></header>
  <form class="stack" onsubmit={importBackup}>
    <p class="muted small" style="margin:0">{t('backup.importHint')}</p>
    <label class="field">
      {t('backup.file')}
      <FileButton accept=".json,.gz,application/json,application/gzip" bind:files required />
    </label>
    <label class="field">
      {t('backup.passphrase')}
      <input type="password" bind:value={passphrase} autocomplete="off" maxlength={maxLength} required />
    </label>
    <div class="row">
      <button class="danger" disabled={importing || !ready} aria-describedby={ready ? undefined : 'restore-needs'}>
        {importing ? t('login.pleaseWait') : t('backup.restore')}
      </button>
      {#if !ready}<span id="restore-needs" class="muted small">{t('backup.needFile')}</span>{/if}
    </div>
    <SetupHelp guide="backup-and-restore">
      <p>{t('backup.setupExport')}</p>
      <p>{t('backup.setupRestore')}</p>
    </SetupHelp>
  </form>
</section>
