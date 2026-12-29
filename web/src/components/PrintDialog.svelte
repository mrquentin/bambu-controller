<script lang="ts">
  import { onMount } from 'svelte';
  import type { PrinterTray, ProjectPlate, ProjectPreview } from '../../../shared/api.ts';
  import { matchTrays, sameMaterial } from '../../../shared/filament.ts';
  import { projectName } from '../../../shared/files.ts';
  import { PLATE, type PrintRequest } from '../../../shared/forms.ts';
  import { EXTERNAL_TRAY } from '../../../shared/printer.ts';
  import { api } from '../lib/api';
  import { formatDuration } from '../lib/bambu';
  import { estimateCost, formatGrams, formatKwh, formatMoney } from '../lib/filament';
  import { t } from '../lib/i18n.svelte';
  import { backdrop, modal } from '../lib/motion';
  import { toast, toastError } from '../lib/toast.svelte';
  import Icon from './Icon.svelte';
  import Trans from './Trans.svelte';

  /**
   * Start a sliced project: pick the plate (with its thumbnail and the
   * slicer's estimates), map each filament to a loaded tray, check the file
   * was sliced for this printer, and see what it will cost.
   */
  let {
    printerId,
    path,
    source = 'printer',
    onClose,
  }: {
    printerId: number;
    path: string;
    /** library: the file is sent to the printer when the print starts. */
    source?: 'printer' | 'library';
    onClose: () => void;
  } = $props();

  let preview = $state<ProjectPreview | null>(null);
  let loadError = $state<string | null>(null);
  let plateIndex = $state(1);
  /** Tray per slicer slot; -1 = not mapped. */
  let mapping = $state<Record<number, number>>({});
  let opts = $state({ bedLeveling: true, flowCali: true, vibrationCali: false, timelapse: false, layerInspect: true });
  /** Without a preview: the old form's plate number and AMS switch. */
  let manual = $state({ plate: 1, useAms: true });
  let busy = $state(false);

  const q = (p: string) => encodeURIComponent(p);
  /** The project's name (its file name without .gcode.3mf); the full path goes under it. */
  const fileName = $derived(path.split('/').pop() ?? path);
  const from = $derived(source === 'library' ? '&source=library' : '');

  onMount(async () => {
    try {
      preview = await api<ProjectPreview>(`/api/printers/${printerId}/files/project?path=${q(path)}${from}`);
      plateIndex = preview.plates[0].index;
    } catch (err) {
      loadError = (err as Error).message;
    }
  });

  const plate = $derived<ProjectPlate | null>(preview?.plates.find((p) => p.index === plateIndex) ?? null);
  const loaded = $derived((preview?.trays ?? []).filter((tr) => tr.material !== null));
  const amsTrays = $derived(loaded.filter((tr) => tr.tray !== EXTERNAL_TRAY));
  const external = $derived(loaded.find((tr) => tr.tray === EXTERNAL_TRAY) ?? null);

  // A new plate gets a suggested mapping: same material, nearest color.
  $effect(() => {
    const p = plate;
    if (!p) return;
    const suggested = matchTrays(p.filaments, amsTrays.length ? amsTrays : loaded);
    mapping = Object.fromEntries(p.filaments.map((f) => [f.slot, suggested.get(f.slot) ?? -1]));
  });

  const trayOf = (tray: number): PrinterTray | undefined => preview?.trays.find((tr) => tr.tray === tray);
  const usesExternal = $derived(plate ? plate.filaments.some((f) => mapping[f.slot] === EXTERNAL_TRAY) : false);
  const useAms = $derived(amsTrays.length > 0 && !usesExternal);

  const warnings = $derived.by(() => {
    const out: string[] = [];
    if (!preview || !plate) return out;
    if (plate.printerModel && plate.printerModel !== preview.printer.model) {
      out.push(t('print.wrongModel', { sliced: plate.printerModel, model: preview.printer.model }));
    }
    if (plate.nozzleDiameter && preview.printer.nozzleDiameter && Math.abs(plate.nozzleDiameter - preview.printer.nozzleDiameter) > 0.01) {
      out.push(t('print.wrongNozzle', { sliced: plate.nozzleDiameter, nozzle: preview.printer.nozzleDiameter }));
    }
    if (usesExternal && plate.filaments.length > 1) out.push(t('print.externalSingle'));
    for (const f of plate.filaments) {
      const tray = mapping[f.slot];
      if (tray === undefined || tray < 0) {
        if (loaded.length) out.push(t('print.unmapped', { slot: f.slot, material: f.material ?? '?' }));
        continue;
      }
      const tr = trayOf(tray);
      if (tr?.material && f.material && !sameMaterial(tr.material, f.material)) {
        out.push(t('print.materialMismatch', { slot: f.slot, material: f.material, tray: tr.label, loaded: tr.material }));
      }
      if (tr?.spool && tr.spool.remainingG < f.usedG) {
        out.push(t('print.lowSpool', { tray: tr.label, left: formatGrams(tr.spool.remainingG), needed: formatGrams(f.usedG) }));
      }
    }
    return out;
  });

  const estimate = $derived.by(() => {
    if (!preview || !plate) return null;
    const parts = plate.filaments.map((f) => ({ grams: f.usedG, perGram: trayOf(mapping[f.slot] ?? -1)?.spool?.pricePerG ?? null }));
    return estimateCost(parts, plate.predictionS, preview.printer.powerW, preview.costs);
  });

  const canStart = $derived(!busy && (preview ? !!plate && !(usesExternal && plate.filaments.length > 1) : true));

  async function start() {
    busy = true;
    let body: PrintRequest;
    if (preview && plate) {
      const size = Math.max(0, ...plate.filaments.map((f) => f.slot));
      const amsMapping = Array.from({ length: size }, (_, i) => mapping[i + 1] ?? -1);
      body = { path, source, plate: plate.index, ...opts, useAms, ...(useAms && size ? { amsMapping } : {}) };
    } else {
      body = { path, source, plate: manual.plate, useAms: manual.useAms, ...opts };
    }
    try {
      await api(`/api/printers/${printerId}/print`, { body });
      toast(t('files.printStarted'), 'success');
      onClose();
    } catch (err) {
      toastError(err);
    } finally {
      busy = false;
    }
  }

  const trayText = (tr: PrinterTray) =>
    `${tr.label} · ${tr.material ?? t('ams.empty')}${tr.spool ? ` · ${formatGrams(tr.spool.remainingG)}` : ''}`;
</script>

<svelte:window onkeydown={(e) => e.key === 'Escape' && onClose()} />

<!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_static_element_interactions -->
<div class="modal-backdrop" transition:backdrop onclick={(e) => e.target === e.currentTarget && onClose()}>
  <div class="modal stack" transition:modal role="dialog" aria-modal="true" aria-labelledby="print-title">
    <div class="head">
      <h2 id="print-title">{t('files.startPrint')}</h2>
      <p class="file">
        <b title={fileName}>{projectName(fileName)}</b>
        <span class="muted small path">{path}</span>
      </p>
    </div>

    {#if !preview && !loadError}
      <p class="muted">{t('print.reading')}</p>
    {:else if loadError}
      <div class="alert warn small">{t('print.noPreview', { error: loadError })}</div>
      <label class="field">
        {t('files.plate')}
        <input type="number" min={PLATE.min} max={PLATE.max} bind:value={manual.plate} />
      </label>
      <label class="row"><input type="checkbox" bind:checked={manual.useAms} /> {t('files.useAms')}</label>
    {:else if preview && plate}
      {#if preview.plates.length > 1}
        <div class="plates" role="radiogroup" aria-label={t('print.plates')}>
          {#each preview.plates as p (p.index)}
            <button
              role="radio"
              aria-checked={p.index === plateIndex}
              class="plate"
              class:on={p.index === plateIndex}
              onclick={() => (plateIndex = p.index)}
            >
              {#if p.thumbnail}
                <img src="/api/printers/{printerId}/files/project/thumbnail?path={q(path)}{from}&plate={p.index}" alt="" loading="lazy" />
              {:else}
                <span class="no-thumb"></span>
              {/if}
              <span class="small">{t('print.plate', { index: p.index })}</span>
            </button>
          {/each}
        </div>
      {:else if plate.thumbnail}
        <img class="hero" src="/api/printers/{printerId}/files/project/thumbnail?path={q(path)}{from}&plate={plate.index}" alt={t('print.plate', { index: plate.index })} />
      {/if}

      <dl class="facts small">
        <div><dt>{t('print.time')}</dt><dd>{plate.predictionS ? formatDuration(plate.predictionS / 60) : '—'}</dd></div>
        <div><dt>{t('print.filament')}</dt><dd>{formatGrams(plate.weightG ?? plate.filaments.reduce((n, f) => n + f.usedG, 0))}</dd></div>
        <div><dt>{t('print.objects')}</dt><dd>{plate.objects || '—'}</dd></div>
        <div>
          <dt>{t('print.cost')}</dt>
          <dd title={estimate?.kwh ? formatKwh(estimate.kwh) : undefined}>{estimate?.total !== null && estimate ? `≈ ${formatMoney(estimate.total, preview.costs.currency)}` : '—'}</dd>
        </div>
        {#if plate.printerModel}<div><dt>{t('print.slicedFor')}</dt><dd>{plate.printerModel}{plate.nozzleDiameter ? ` · ${plate.nozzleDiameter} mm` : ''}</dd></div>{/if}
      </dl>

      {#if plate.filaments.length}
        <div class="stack mapping">
          <h3>{t('print.mapping')}</h3>
          {#each plate.filaments as f (f.slot)}
            {@const tr = trayOf(mapping[f.slot] ?? -1)}
            <div class="map-row">
              <span class="from">
                <span class="swatch" style="background:{f.color ?? 'transparent'}" title={f.color ?? ''}></span>
                <span class="slot">
                  <b>{f.material ?? '?'}</b>
                  <span class="muted small">{t('print.slot', { slot: f.slot })} · {formatGrams(f.usedG)}</span>
                </span>
              </span>
              <span class="to">
                <span class="arrow muted"><Icon name="arrow-right" size={16} /></span>
                <span class="swatch" style="background:{tr?.color ?? 'transparent'}"></span>
                <select bind:value={mapping[f.slot]} aria-label={t('print.trayFor', { slot: f.slot })} disabled={!loaded.length}>
                <option value={-1}>{loaded.length ? t('print.noTray') : t('print.noTrays')}</option>
                {#each amsTrays as option (option.tray)}<option value={option.tray}>{trayText(option)}</option>{/each}
                {#if external}<option value={external.tray}>{trayText(external)}</option>{/if}
                </select>
              </span>
            </div>
          {/each}
        </div>
      {/if}

      {#each warnings as w}<div class="alert warn small">{w}</div>{/each}
    {/if}

    <details>
      <summary class="small">{t('print.options')}</summary>
      <div class="stack options">
        <label class="row"><input type="checkbox" bind:checked={opts.bedLeveling} /> {t('files.bedLeveling')}</label>
        <label class="row"><input type="checkbox" bind:checked={opts.flowCali} /> {t('files.flowCali')}</label>
        <label class="row"><input type="checkbox" bind:checked={opts.vibrationCali} /> {t('files.vibrationCali')}</label>
        <label class="row"><input type="checkbox" bind:checked={opts.layerInspect} /> {t('print.layerInspect')}</label>
      </div>
    </details>
    <label class="row"><input type="checkbox" bind:checked={opts.timelapse} /> {t('files.timelapse')}</label>

    {#if loadError}
      <p class="muted small" style="margin:0">
        <Trans key="files.printHint">{#snippet ext()}<code>.gcode.3mf</code>{/snippet}</Trans>
      </p>
    {/if}
    <div class="row">
      <span class="spacer"></span>
      <button onclick={onClose}>{t('common.cancel')}</button>
      <button class="primary" onclick={start} disabled={!canStart || (!preview && !loadError)}>
        {busy && source === 'library' ? t('files.sending') : t('files.startPrint')}
      </button>
    </div>
  </div>
</div>

<style>
  .modal {
    width: min(600px, 100%);
  }
  .head {
    display: flex;
    flex-direction: column;
    gap: 6px;
  }
  .file {
    display: flex;
    flex-direction: column;
    gap: 2px;
    margin: 0;
    min-width: 0;
  }
  .file b {
    font-size: 1.05rem;
    overflow-wrap: anywhere;
  }
  .path {
    overflow-wrap: anywhere;
  }
  .plates {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(96px, 1fr));
    gap: 8px;
  }
  .plate {
    flex-direction: column;
    gap: 4px;
    padding: 6px;
  }
  .plate.on {
    border-color: var(--accent);
    box-shadow: inset 0 0 0 1px var(--accent);
  }
  .plate img,
  .no-thumb {
    width: 100%;
    aspect-ratio: 1;
    object-fit: contain;
    border-radius: 6px;
    background: var(--bg);
    display: block;
  }
  .hero {
    max-height: 220px;
    object-fit: contain;
    align-self: center;
    border-radius: var(--radius-sm);
    background: var(--bg);
  }
  /* Up to five facts: one row in the dialog, two on phones. */
  .facts {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(92px, 1fr));
    gap: 8px 16px;
    margin: 0;
  }
  .facts dt {
    color: var(--muted);
  }
  .facts dd {
    margin: 0;
    font-weight: 600;
  }
  .mapping h3 {
    margin-top: 4px;
  }
  .map-row {
    display: grid;
    grid-template-columns: minmax(0, 1fr) minmax(0, 1.4fr);
    align-items: center;
    gap: 8px 12px;
  }
  .from,
  .to {
    display: flex;
    align-items: center;
    gap: 8px;
    min-width: 0;
  }
  .arrow {
    display: inline-flex;
  }
  .slot {
    display: flex;
    flex-direction: column;
    min-width: 0;
  }
  .map-row select {
    min-width: 0;
    width: 100%;
  }
  .swatch {
    flex: none;
    width: 18px;
    height: 18px;
    border-radius: 50%;
    border: 2px solid var(--border);
    display: inline-block;
  }
  details summary {
    cursor: pointer;
    color: var(--muted);
  }
  .options {
    padding: 8px 0 0 4px;
    gap: 6px;
  }
  /* Phones: the slicer's filament, then → tray on the line under it (never split). */
  @media (max-width: 520px) {
    .map-row {
      grid-template-columns: minmax(0, 1fr);
      gap: 6px;
      padding-bottom: 10px;
      border-bottom: 1px solid var(--border);
    }
    .map-row:last-child {
      border-bottom: none;
      padding-bottom: 0;
    }
    .to {
      padding-left: 4px;
    }
  }
</style>
