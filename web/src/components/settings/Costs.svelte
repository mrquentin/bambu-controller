<script lang="ts">
  import { onMount } from 'svelte';
  import type { CostsInfo, CostsRequest } from '../../../../shared/api.ts';
  import { COSTS } from '../../../../shared/forms.ts';
  import { api } from '../../lib/api';
  import { t } from '../../lib/i18n.svelte';
  import { orToast, toast, toastError } from '../../lib/toast.svelte';

  /** Admins: prices for job costs, and each printer's power draw. */
  const CURRENCIES = ['EUR', 'USD', 'GBP', 'CHF', 'CAD', 'AUD', 'JPY', 'CNY', 'SEK', 'NOK', 'DKK', 'PLN', 'CZK', 'NZD', 'BRL', 'INR'];

  let form = $state<CostsRequest | null>(null);
  let busy = $state(false);

  const toForm = (info: CostsInfo): CostsRequest => ({
    currency: info.currency,
    filamentPerKg: info.filamentPerKg,
    energyPerKwh: info.energyPerKwh,
    printers: info.printers.map((p) => ({ id: p.id, powerW: p.powerW })),
  });
  let names = $state<Record<number, string>>({});

  onMount(async () => {
    const info = await orToast(api<CostsInfo>('/api/costs'), null);
    if (info) {
      names = Object.fromEntries(info.printers.map((p) => [p.id, `${p.name} (${p.model})`]));
      form = toForm(info);
    }
  });

  /** Empty inputs bind as null or ''. */
  const amount = (v: unknown) => (v === null || v === undefined || v === '' ? null : Number(v));

  async function save(event: SubmitEvent) {
    event.preventDefault();
    if (!form) return;
    busy = true;
    try {
      const body: CostsRequest = {
        currency: form.currency.trim().toUpperCase(),
        filamentPerKg: amount(form.filamentPerKg),
        energyPerKwh: amount(form.energyPerKwh),
        printers: form.printers.map((p) => ({ id: p.id, powerW: amount(p.powerW) })),
      };
      form = toForm(await api<CostsInfo>('/api/costs', { method: 'PUT', body }));
      toast(t('costs.saved'), 'success');
    } catch (err) {
      toastError(err);
    } finally {
      busy = false;
    }
  }
</script>

<section class="card stack">
  <header style="margin:0"><h2>{t('costs.title')}</h2></header>
  <p class="muted small" style="margin:0">{t('costs.intro')}</p>
  {#if !form}
    <p class="muted">{t('common.loading')}</p>
  {:else}
    <form class="stack" onsubmit={save}>
      <div class="grid3">
        <label class="field">
          {t('costs.currency')}
          <input bind:value={form.currency} list="currencies" required maxlength="3" pattern="[A-Za-z]{'{3}'}" class="mono" />
          <datalist id="currencies">{#each CURRENCIES as c}<option value={c}></option>{/each}</datalist>
        </label>
        <label class="field">
          {t('costs.filamentPerKg', { currency: form.currency })}
          <input type="number" bind:value={form.filamentPerKg} min={COSTS.price.min} max={COSTS.price.max} step="0.01" placeholder="25" />
        </label>
        <label class="field">
          {t('costs.energyPerKwh', { currency: form.currency })}
          <input type="number" bind:value={form.energyPerKwh} min={COSTS.price.min} max={COSTS.price.max} step="0.0001" placeholder="0.25" />
        </label>
      </div>
      <p class="muted small" style="margin:0">{t('costs.filamentHint')}</p>

      <h3>{t('costs.powerTitle')}</h3>
      <p class="muted small" style="margin:0">{t('costs.powerHint')}</p>
      {#if form.printers.length === 0}
        <p class="muted small" style="margin:0">{t('filament.noPrinters')}</p>
      {:else}
        <div class="stack printers">
          {#each form.printers as p (p.id)}
            <label class="power">
              <span>{names[p.id]}</span>
              <span class="row">
                <input type="number" bind:value={p.powerW} min={COSTS.power.min} max={COSTS.power.max} step="1" placeholder="150" aria-label={t('costs.powerOf', { name: names[p.id] })} />
                <span class="muted small">W</span>
              </span>
            </label>
          {/each}
        </div>
      {/if}
      <p class="muted small" style="margin:0">{t('costs.appliesHint')}</p>
      <div><button class="primary" disabled={busy}>{t('common.save')}</button></div>
    </form>
  {/if}
</section>

<style>
  .grid3 {
    display: grid;
    grid-template-columns: repeat(3, minmax(0, 1fr));
    gap: 12px;
  }
  .power {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    flex-wrap: wrap;
  }
  .power input {
    width: 110px;
  }
  @media (max-width: 600px) {
    .grid3 {
      grid-template-columns: minmax(0, 1fr);
    }
  }
</style>
