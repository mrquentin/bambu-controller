<script lang="ts">
  import { onMount } from 'svelte';
  import type { CostsInfo, PrinterTray, PrinterTrays, Spool } from '../../../shared/api.ts';
  import { colorDistance, sameMaterial } from '../../../shared/filament.ts';
  import { printerPage } from '../../../shared/pages.ts';
  import { trayLabel } from '../../../shared/printer.ts';
  import { api } from '../lib/api';
  import { confirmAction } from '../lib/confirm.svelte';
  import { formatGrams, formatMoney } from '../lib/filament';
  import { formatDate, formatTimeAgo, t } from '../lib/i18n.svelte';
  import { backdrop, modal } from '../lib/motion';
  import { can } from '../lib/session.svelte';
  import { toast, toastError } from '../lib/toast.svelte';
  import Icon from '../components/Icon.svelte';
  import IconButton from '../components/IconButton.svelte';
  import PageHeader from '../components/PageHeader.svelte';
  import SpoolForm from '../components/SpoolForm.svelte';

  let spools = $state<Spool[] | null>(null);
  let printers = $state<PrinterTrays[]>([]);
  let costs = $state<CostsInfo | null>(null);
  let error = $state<string | null>(null);
  let showArchived = $state(false);
  let editing = $state<Spool | null | 'new'>(null);
  /** Trays picked in the import dialog ("printerId:tray"); null when closed. */
  let importing = $state<Set<string> | null>(null);
  let importBusy = $state(false);

  /** Trays with filament but no spool of the inventory. */
  const unknown = $derived(
    printers.flatMap((p) => p.trays.filter((tr) => tr.material !== null && tr.spool === null).map((tray) => ({ printer: p, tray }))),
  );
  const key = (printerId: number, tray: number) => `${printerId}:${tray}`;

  /** Spools of the tray's material first, nearest color first; the others after. */
  function options(tray: PrinterTray) {
    const same = active
      .filter((s) => sameMaterial(s.material, tray.material))
      .sort((a, b) => colorDistance(a.color, tray.color) - colorDistance(b.color, tray.color));
    return [...same, ...active.filter((s) => !same.includes(s))];
  }

  /** What an imported spool would start with: the printer's weight and remaining share, else a full 1 kg. */
  function estimate(tray: PrinterTray) {
    const weight = tray.reportedWeightG ?? 1000;
    return tray.remainPercent === null ? weight : (weight * tray.remainPercent) / 100;
  }

  async function importTrays(refs: { printerId: number; tray: number }[]) {
    importBusy = true;
    try {
      const created = await api<Spool[]>('/api/filament/import', { body: { trays: refs } });
      toast(t('filament.imported', { count: created.length }), 'success');
      importing = null;
    } catch (err) {
      toastError(err);
    } finally {
      importBusy = false;
    }
    load();
  }

  const currency = $derived(costs?.currency ?? 'EUR');
  const active = $derived((spools ?? []).filter((s) => s.archivedAt === null));
  const archived = $derived((spools ?? []).filter((s) => s.archivedAt !== null));
  const shown = $derived(showArchived ? archived : active);
  const leftG = $derived(active.reduce((sum, s) => sum + s.remainingG, 0));
  /** Price per gram: the spool's own price, else the default price per kg (Settings → Costs). */
  const perGram = (s: Spool) =>
    s.price !== null && s.weightG > 0 ? s.price / s.weightG : costs?.filamentPerKg != null ? costs.filamentPerKg / 1000 : null;
  const priced = $derived(active.filter((s) => perGram(s) !== null));
  const value = $derived(priced.length ? priced.reduce((sum, s) => sum + perGram(s)! * s.remainingG, 0) : null);
  const low = $derived(active.filter((s) => s.remainingG / s.weightG < 0.15).length);

  async function load() {
    try {
      const [s, p] = await Promise.all([api<Spool[]>('/api/spools'), api<PrinterTrays[]>('/api/filament/trays')]);
      spools = s;
      printers = p;
      error = null;
    } catch (err) {
      error = (err as Error).message;
    }
  }

  onMount(() => {
    load();
    api<CostsInfo>('/api/costs').then((c) => (costs = c)).catch(() => {});
    const timer = setInterval(load, 20_000);
    return () => clearInterval(timer);
  });

  async function place(spoolId: number | null, printerId: number, tray: number, current: number | null) {
    try {
      if (spoolId === null) {
        if (current !== null) await api(`/api/spools/${current}/location`, { method: 'PUT', body: { printerId: null, tray: null } });
      } else {
        await api(`/api/spools/${spoolId}/location`, { method: 'PUT', body: { printerId, tray } });
      }
      toast(t('spools.placed'), 'success');
    } catch (err) {
      toastError(err);
    }
    load();
  }

  async function remove(spool: Spool) {
    const ok = await confirmAction({
      title: t('spools.confirmDeleteTitle'),
      message: t('spools.confirmDelete', { name: spoolName(spool) }),
      confirmLabel: t('common.delete'),
      danger: true,
    });
    if (!ok) return;
    try {
      await api(`/api/spools/${spool.id}`, { method: 'DELETE' });
      toast(t('spools.deleted'), 'success');
      load();
    } catch (err) {
      toastError(err);
    }
  }

  function spoolName(s: Pick<Spool, 'name' | 'brand' | 'material'>) {
    return [s.brand, s.name].filter(Boolean).join(' ') || s.material;
  }

  const pct = (s: Pick<Spool, 'remainingG' | 'weightG'>) => Math.max(0, Math.min(100, (s.remainingG / s.weightG) * 100));

  function location(s: Spool) {
    if (s.printerId === null || s.tray === null) return null;
    return `${s.printerName ?? '?'} · ${trayLabel(s.tray)}`;
  }
</script>

<div class="container stack">
  <PageHeader title={t('filament.title')}>
    {#snippet actions()}
      {#if can('operator')}
        <button class="primary" onclick={() => (editing = 'new')}><Icon name="plus" size={16} /> {t('spools.add')}</button>
      {/if}
    {/snippet}
  </PageHeader>

  {#if error}<div class="alert error">{error}</div>{/if}

  {#if spools === null && !error}
    <div class="empty">{t('common.loading')}</div>
  {:else if spools}
    <section class="tiles">
      <div class="card tile">
        <span class="muted small">{t('filament.activeSpools')}</span>
        <strong class="num">{active.length}</strong>
        {#if low}<span class="small tone-warn">{t('filament.low', { count: low })}</span>{/if}
      </div>
      <div class="card tile">
        <span class="muted small">{t('filament.left')}</span>
        <strong class="num">{formatGrams(leftG)}</strong>
      </div>
      {#if value !== null}
        <div class="card tile">
          <span class="muted small">{t('filament.value')}</span>
          <strong class="num">{formatMoney(value, currency)}</strong>
        </div>
      {:else if can('admin')}
        <a class="card tile tile-link" href="#/settings/costs">
          <span class="muted small">{t('filament.value')}</span>
          <span class="small">{t('filament.setPrices')}</span>
        </a>
      {/if}
    </section>

    <section class="card stack">
      <header style="margin:0">
        <h2>{t('filament.loaded')}</h2>
        {#if unknown.length && can('operator')}
          <button class="small primary" onclick={() => (importing = new Set(unknown.map((u) => key(u.printer.printerId, u.tray.tray))))}>
            {t('filament.importAll', { count: unknown.length })}
          </button>
        {/if}
      </header>
      {#if unknown.length}
        <div class="alert info small">{t('filament.unknownHint', { count: unknown.length })}</div>
      {/if}
      {#if printers.length === 0}
        <p class="muted small" style="margin:0">{t('filament.noPrinters')}</p>
      {/if}
      {#each printers as p (p.printerId)}
        <div class="stack printer">
          <div class="row">
            <a href={printerPage(p.printerId)}><b>{p.printerName}</b></a>
            {#if !p.online}<span class="badge tone-muted">{t('connection.offline')}</span>{/if}
          </div>
          {#if p.trays.length === 0}
            <p class="muted small" style="margin:0">{p.online ? t('filament.noTrays') : t('filament.offlineTrays')}</p>
          {:else}
            <div class="trays">
              {#each p.trays as tray (tray.tray)}
                {@const spool = tray.spool}
                <div class="tray">
                  <div class="row tray-head">
                    <span class="swatch" style="background:{tray.color ?? 'transparent'}"></span>
                    <b>{tray.label}</b>
                    <span class="muted small">{tray.material ?? t('ams.empty')}</span>
                    {#if tray.remainPercent !== null}<span class="spacer"></span><span class="muted small">{t('unit.percent', { value: tray.remainPercent })}</span>{/if}
                  </div>
                  {#if spool}
                    <div class="small spool-line ellipsis" title={spoolName(spool)}>{spoolName(spool)}</div>
                    <div class="progress thin"><div style="width:{pct(spool)}%"></div></div>
                    <span class="muted small num">{t('filament.ofWeight', { left: formatGrams(spool.remainingG), total: formatGrams(spool.weightG) })}</span>
                  {:else}
                    {#if tray.material}
                      <span class="small tone-warn">{t('filament.notInInventory')}</span>
                      {#if can('operator')}
                        <button class="small" onclick={() => importTrays([{ printerId: p.printerId, tray: tray.tray }])} disabled={importBusy}>
                          {t('filament.addThis')}
                        </button>
                      {/if}
                    {:else}
                      <span class="muted small">{t('filament.noSpool')}</span>
                    {/if}
                  {/if}
                  {#if can('operator')}
                    <select
                      aria-label={t('filament.assign', { tray: tray.label })}
                      value={spool?.id ?? ''}
                      onchange={(e) => {
                        const v = (e.currentTarget as HTMLSelectElement).value;
                        place(v === '' ? null : Number(v), p.printerId, tray.tray, spool?.id ?? null);
                      }}
                    >
                      <option value="">{t('filament.noSpoolOption')}</option>
                      {#each options(tray) as s (s.id)}
                        <option value={s.id}>
                          {spoolName(s)} · {formatGrams(s.remainingG)}{location(s) && s.id !== spool?.id ? ` (${location(s)})` : ''}
                        </option>
                      {/each}
                    </select>
                  {/if}
                </div>
              {/each}
            </div>
          {/if}
        </div>
      {/each}
      <p class="muted small" style="margin:0">{t('filament.loadedHint')}</p>
    </section>

    <section class="card stack table-panel">
      <header style="margin:0">
        <h2>{t('filament.spools')}</h2>
        <div class="row">
          <button class="small" class:active={!showArchived} onclick={() => (showArchived = false)}>{t('filament.active', { count: active.length })}</button>
          <button class="small" class:active={showArchived} onclick={() => (showArchived = true)}>{t('filament.archived', { count: archived.length })}</button>
        </div>
      </header>
      {#if shown.length === 0}
        <p class="muted small" style="margin:0">{showArchived ? t('filament.noArchived') : t('filament.none')}</p>
      {:else}
        <table class="spools">
          <thead>
            <tr>
              <th>{t('filament.spool')}</th>
              <th>{t('filament.remaining')}</th>
              <th>{t('filament.price')}</th>
              <th>{t('filament.location')}</th>
              <th>{t('filament.lastUsed')}</th>
              <th><span class="visually-hidden">{t('history.actions')}</span></th>
            </tr>
          </thead>
          <tbody>
            {#each shown as s (s.id)}
              <tr>
                <td class="what">
                  <span class="swatch" style="background:{s.color}" title={s.color}></span>
                  <span class="stack" style="gap:0">
                    <b>{spoolName(s)}</b>
                    <span class="muted small">{s.material}{s.tagUid ? ' · RFID' : ''}</span>
                  </span>
                </td>
                <td data-label={t('filament.remaining')}>
                  <div class="progress thin" class:low={pct(s) < 15}><div style="width:{pct(s)}%"></div></div>
                  <span class="small num">{t('filament.ofWeight', { left: formatGrams(s.remainingG), total: formatGrams(s.weightG) })}</span>
                </td>
                <td class="small num" class:unset={s.price === null} data-label={t('filament.price')}>{s.price === null ? '—' : formatMoney(s.price, currency)}</td>
                <td class="small" class:unset={location(s) === null} data-label={t('filament.location')}>{location(s) ?? '—'}</td>
                <td class="small" class:unset={!s.lastUsedAt} data-label={t('filament.lastUsed')} title={s.lastUsedAt ? formatDate(s.lastUsedAt) : undefined}>
                  {#if s.lastUsedAt}{formatTimeAgo(s.lastUsedAt)}{:else}<span class="muted">{t('common.never')}</span>{/if}
                </td>
                <td class="actions">
                  {#if can('operator')}
                    <IconButton icon="pencil" label={t('spools.edit')} variant="ghost" size="small" onclick={() => (editing = s)} />
                    <IconButton icon="trash" label={t('common.delete')} variant="ghost" size="small" onclick={() => remove(s)} />
                  {/if}
                </td>
              </tr>
            {/each}
          </tbody>
        </table>
      {/if}
    </section>
  {/if}
</div>

{#if importing}
  <!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_static_element_interactions -->
  <div class="modal-backdrop" transition:backdrop onclick={(e) => e.target === e.currentTarget && (importing = null)}>
    <div class="modal stack" transition:modal role="dialog" aria-modal="true" aria-labelledby="import-title">
      <h2 id="import-title">{t('filament.importTitle')}</h2>
      <p class="muted small" style="margin:0">{t('filament.importIntro')}</p>
      <div class="stack import-list">
        {#each unknown as u (key(u.printer.printerId, u.tray.tray))}
          {@const k = key(u.printer.printerId, u.tray.tray)}
          <label class="import-row">
            <input
              type="checkbox"
              checked={importing.has(k)}
              onchange={(e) => {
                const next = new Set(importing);
                if ((e.currentTarget as HTMLInputElement).checked) next.add(k);
                else next.delete(k);
                importing = next;
              }}
            />
            <span class="swatch" style="background:{u.tray.color ?? 'transparent'}"></span>
            <span class="stack" style="gap:0;min-width:0">
              <b>{u.tray.name ?? u.tray.material} <span class="muted small">· {u.printer.printerName} {u.tray.label}</span></b>
              <span class="muted small">
                {u.tray.material}{u.tray.tagged ? ' · RFID' : ''} ·
                {u.tray.remainPercent === null ? t('filament.importFull', { grams: formatGrams(estimate(u.tray)) }) : t('filament.importLeft', { percent: u.tray.remainPercent, grams: formatGrams(estimate(u.tray)) })}
              </span>
            </span>
          </label>
        {/each}
      </div>
      <p class="muted small" style="margin:0">{t('filament.importEdit')}</p>
      <div class="row">
        <span class="spacer"></span>
        <button onclick={() => (importing = null)}>{t('common.cancel')}</button>
        <button
          class="primary"
          disabled={importBusy || importing.size === 0}
          onclick={() =>
            importTrays(unknown.filter((u) => importing!.has(key(u.printer.printerId, u.tray.tray))).map((u) => ({ printerId: u.printer.printerId, tray: u.tray.tray })))}
        >
          {t('filament.importCount', { count: importing.size })}
        </button>
      </div>
    </div>
  </div>
{/if}

{#if editing !== null}
  <SpoolForm
    spool={editing === 'new' ? null : editing}
    {currency}
    defaultPerKg={costs?.filamentPerKg ?? null}
    onClose={() => (editing = null)}
    onDone={() => {
      editing = null;
      load();
    }}
  />
{/if}

<style>
  .import-list {
    gap: 8px;
    max-height: 50vh;
    overflow: auto;
  }
  .import-row {
    display: flex;
    align-items: center;
    gap: 10px;
    padding: 8px;
    border: 1px solid var(--border);
    border-radius: var(--radius-sm);
  }
  .tiles {
    display: flex;
    flex-wrap: wrap;
    gap: 16px;
  }
  .tiles > .tile {
    flex: 1 1 180px;
    min-width: 0;
  }
  .tile {
    display: flex;
    flex-direction: column;
    gap: 2px;
  }
  .tile strong {
    font-size: 1.5rem;
    font-weight: 600;
  }
  .printer + .printer {
    border-top: 1px solid var(--border);
    padding-top: 12px;
  }
  .trays {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(min(200px, 100%), 1fr));
    gap: 10px;
  }
  .tray {
    display: flex;
    flex-direction: column;
    gap: 6px;
    padding: 10px;
    border: 1px solid var(--border);
    border-radius: var(--radius-sm);
    background: var(--bg-2);
    min-width: 0;
  }
  .tray-head {
    flex-wrap: nowrap;
  }
  .tray select {
    width: 100%;
    font-size: 0.85rem;
    padding: 6px 8px;
  }
  .spool-line {
    font-weight: 500;
    min-width: 0;
  }
  .ellipsis {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .swatch {
    width: 18px;
    height: 18px;
    border-radius: 50%;
    flex: none;
    display: inline-block;
    /* A ring that shows on white and black filament, in both themes. */
    box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--text) 30%, transparent);
  }
  .tile-link {
    color: inherit;
  }
  .tile-link .small {
    color: var(--accent);
  }
  .tile-link:hover {
    border-color: var(--hover-border);
    text-decoration: none;
  }
  .progress.thin {
    height: 6px;
    margin-bottom: 2px;
  }
  .progress.low > div {
    background: var(--warn);
  }
  .what {
    display: flex;
    align-items: center;
    gap: 10px;
  }
  .spools td {
    vertical-align: middle;
  }
  .spools td:nth-child(2) {
    min-width: 140px;
  }
  .actions {
    text-align: right;
    white-space: nowrap;
  }
  .actions :global(.icon-btn) {
    display: inline-flex;
    margin-left: 2px;
    vertical-align: middle;
  }
  @media (max-width: 700px) {
    .tiles {
      gap: 8px;
    }
    .tiles > .tile {
      flex-basis: 96px;
      padding: 10px 12px;
    }
    .tile strong {
      font-size: 1.15rem;
    }
  }
  @container table-panel (max-width: 720px) {
    .spools thead {
      display: none;
    }
    .spools tr {
      display: grid;
      grid-template-columns: minmax(0, 1fr) auto;
      gap: 4px 8px;
      padding: 10px 0;
      border-bottom: 1px solid var(--border);
    }
    .spools td {
      border-bottom: none;
      padding: 0 4px;
      overflow-wrap: anywhere;
    }
    .spools td.what {
      grid-column: 1;
    }
    .spools td.actions {
      grid-column: 2;
      grid-row: 1;
    }
    .spools td[data-label] {
      grid-column: 1 / -1;
      color: var(--muted);
    }
    /* Phones: leave out the lines with nothing to say ("Price: —", "Last used: never"). */
    .spools td.unset {
      display: none;
    }
    .spools td[data-label]:not(:nth-child(2))::before {
      content: attr(data-label) ': ';
    }
  }
</style>
