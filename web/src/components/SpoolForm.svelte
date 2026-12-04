<script lang="ts">
  import type { Spool, SpoolRequest } from '../../../shared/api.ts';
  import { MATERIALS, SPOOL } from '../../../shared/forms.ts';
  import { api } from '../lib/api';
  import { t } from '../lib/i18n.svelte';
  import { toast, toastError } from '../lib/toast.svelte';

  /** Add a spool (no `spool`) or edit one. */
  let { spool, currency, onDone, onClose }: { spool: Spool | null; currency: string; onDone: (saved: Spool) => void; onClose: () => void } = $props();

  // A copy of the spool being edited: changes only apply on save.
  // svelte-ignore state_referenced_locally
  const start = spool;
  let form = $state<SpoolRequest>({
    name: start?.name ?? '',
    brand: start?.brand ?? '',
    material: start?.material ?? 'PLA',
    color: start?.color ?? '#808080',
    weightG: start?.weightG ?? 1000,
    remainingG: start?.remainingG ?? 1000,
    price: start?.price ?? null,
    notes: start?.notes ?? '',
    archived: start ? start.archivedAt !== null : false,
  });
  let busy = $state(false);
  // A new spool starts full: the remaining weight follows the spool weight until changed.
  let remainingTouched = $state(start !== null);

  $effect(() => {
    if (!remainingTouched) form.remainingG = form.weightG;
  });

  async function save(event: SubmitEvent) {
    event.preventDefault();
    busy = true;
    const body: SpoolRequest = {
      ...form,
      name: form.name?.trim() || null,
      brand: form.brand?.trim() || null,
      notes: form.notes?.trim() || null,
      price: form.price === null || (form.price as unknown) === '' ? null : Number(form.price),
    };
    try {
      const saved = spool
        ? await api<Spool>(`/api/spools/${spool.id}`, { method: 'PUT', body })
        : await api<Spool>('/api/spools', { body });
      toast(spool ? t('spools.saved') : t('spools.added'), 'success');
      onDone(saved);
    } catch (err) {
      toastError(err);
    } finally {
      busy = false;
    }
  }
</script>

<svelte:window onkeydown={(e) => e.key === 'Escape' && onClose()} />

<!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_static_element_interactions -->
<div class="modal-backdrop" onclick={(e) => e.target === e.currentTarget && onClose()}>
  <div class="modal" role="dialog" aria-modal="true" aria-labelledby="spool-title">
    <form class="stack" onsubmit={save}>
      <h2 id="spool-title">{spool ? t('spools.edit') : t('spools.add')}</h2>
      <div class="grid2">
        <label class="field">
          {t('spools.brand')}
          <input bind:value={form.brand} maxlength={SPOOL.brand.maxLength} placeholder="Bambu Lab" />
        </label>
        <label class="field">
          {t('spools.name')}
          <input bind:value={form.name} maxlength={SPOOL.name.maxLength} placeholder={t('spools.namePlaceholder')} />
        </label>
        <label class="field">
          {t('spools.material')}
          <input bind:value={form.material} list="materials" required maxlength={SPOOL.material.maxLength} />
          <datalist id="materials">
            {#each MATERIALS as m}<option value={m}></option>{/each}
          </datalist>
        </label>
        <label class="field">
          {t('spools.color')}
          <span class="color">
            <input type="color" bind:value={form.color} aria-label={t('spools.color')} />
            <input bind:value={form.color} pattern={'#[0-9A-Fa-f]{6}'} required class="mono" aria-label={t('spools.colorHex')} />
          </span>
        </label>
        <label class="field">
          {t('spools.weight')}
          <input type="number" bind:value={form.weightG} min={SPOOL.weight.min} max={SPOOL.weight.max} step="1" required />
        </label>
        <label class="field">
          {t('spools.remaining')}
          <input
            type="number"
            bind:value={form.remainingG}
            min="0"
            max={form.weightG}
            step="0.1"
            required
            oninput={() => (remainingTouched = true)}
          />
        </label>
        <label class="field">
          {t('spools.price', { currency })}
          <input type="number" bind:value={form.price} min={SPOOL.price.min} max={SPOOL.price.max} step="0.01" placeholder={t('spools.pricePlaceholder')} />
        </label>
      </div>
      <label class="field">
        {t('spools.notes')}
        <textarea bind:value={form.notes} maxlength={SPOOL.notes.maxLength} rows="2"></textarea>
      </label>
      {#if spool}
        <label class="row"><input type="checkbox" bind:checked={form.archived} /> {t('spools.archivedLabel')}</label>
      {/if}
      <div class="row">
        <span class="spacer"></span>
        <button type="button" onclick={onClose}>{t('common.cancel')}</button>
        <button class="primary" disabled={busy}>{t('common.save')}</button>
      </div>
    </form>
  </div>
</div>

<style>
  .modal {
    width: min(560px, 100%);
  }
  .grid2 {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: 12px;
  }
  .color {
    display: flex;
    gap: 6px;
  }
  .color input[type='color'] {
    width: 44px;
    padding: 2px;
    height: auto;
    flex: none;
  }
  .color input:not([type='color']) {
    flex: 1;
    color: var(--text);
  }
  textarea {
    resize: vertical;
    color: var(--text);
  }
  @media (max-width: 480px) {
    .grid2 {
      grid-template-columns: minmax(0, 1fr);
    }
  }
</style>
