<script lang="ts">
  import { onMount } from 'svelte';
  import type { PrinterDetail } from '../../../shared/api.ts';
  import { api } from '../lib/api';
  import { navigate } from '../lib/router.svelte';
  import { printerPage } from '../../../shared/pages.ts';
  import { toast, toastError } from '../lib/toast.svelte';
  import { t } from '../lib/i18n.svelte';
  import { confirmAction } from '../lib/confirm.svelte';
  import PrinterForm, { type PrinterFormValue } from '../components/PrinterForm.svelte';
  import PageHeader from '../components/PageHeader.svelte';
  import Icon from '../components/Icon.svelte';

  let { id }: { id: number } = $props();

  let form = $state<PrinterFormValue | null>(null);
  // Saved name for the breadcrumb (not the live form field).
  let printerName = $state('');
  let error = $state<string | null>(null);

  onMount(async () => {
    try {
      const d = await api<PrinterDetail>(`/api/printers/${id}`);
      printerName = d.printer.name;
      form = {
        name: d.printer.name,
        model: d.printer.model,
        serial: d.printer.serial,
        ip: d.printer.ip,
        accessCode: '',
        camera: d.printer.camera,
        tlsVerify: d.printer.tls_verify !== 0,
      };
    } catch (err) {
      error = (err as Error).message;
    }
  });

  async function save(value: PrinterFormValue) {
    await api(`/api/printers/${id}`, { method: 'PUT', body: value });
    toast(t('editPrinter.updated'), 'success');
    navigate(`/printer/${id}`);
  }

  async function remove() {
    const ok = await confirmAction({
      title: t('editPrinter.confirmRemoveTitle'),
      message: t('editPrinter.confirmRemove', { name: printerName }),
      confirmLabel: t('common.remove'),
      danger: true,
    });
    if (!ok) return;
    try {
      await api(`/api/printers/${id}`, { method: 'DELETE' });
      toast(t('editPrinter.removed'), 'success');
      navigate('/');
    } catch (err) {
      toastError(err);
    }
  }
</script>

<div class="container form stack">
  <PageHeader
    title={t('editPrinter.title')}
    crumbs={[
      { label: t('nav.printers'), href: '#/' },
      { label: printerName || t('editPrinter.printer'), href: printerPage(id) },
    ]}
  />
  {#if error}<div class="alert error">{error}</div>{/if}
  {#if form}
    <section class="card">
      <PrinterForm bind:value={form} editing submitLabel={t('editPrinter.save')} onSubmit={save} />
    </section>
    <section class="card danger-zone" aria-labelledby="danger-zone-title">
      <div class="stack" style="gap:2px">
        <h2 id="danger-zone-title">{t('editPrinter.removeTitle')}</h2>
        <span class="muted small">{t('editPrinter.removeHint')}</span>
      </div>
      <button class="danger" onclick={remove}><Icon name="trash" size={16} /> {t('editPrinter.removeTitle')}</button>
    </section>
  {/if}
</div>

<style>
  .danger-zone {
    display: flex;
    align-items: center;
    justify-content: space-between;
    flex-wrap: wrap;
    gap: 12px 16px;
    border-color: color-mix(in srgb, var(--danger) 45%, var(--border));
    background: color-mix(in srgb, var(--danger) 4%, var(--card));
  }
  .danger-zone h2 {
    color: var(--danger-text);
  }
</style>
