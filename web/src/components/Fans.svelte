<script lang="ts">
  import type { SendFn } from '../lib/api';
  import { LIMITS, type FanId } from '../../../shared/commands.ts';
  import { fanPercent } from '../lib/bambu';
  import { t } from '../lib/i18n.svelte';

  let { state: s, online, send }: { state: Record<string, any>; online: boolean; send: SendFn } = $props();

  const fans = $derived<{ id: FanId; label: string; value: number | null }[]>([
    { id: 1, label: t('fans.part'), value: fanPercent(s.cooling_fan_speed) },
    { id: 2, label: t('fans.aux'), value: fanPercent(s.big_fan1_speed) },
    { id: 3, label: t('fans.chamber'), value: fanPercent(s.big_fan2_speed) },
  ]);
  const heatbreak = $derived(fanPercent(s.heatbreak_fan_speed));

  // Slider positions while the user drags; cleared once the printer reports back.
  let dragging = $state<Record<number, number>>({});

  async function commit(fan: FanId) {
    const percent = dragging[fan];
    if (percent === undefined) return;
    await send({ action: 'fan', fan, percent });
    setTimeout(() => delete dragging[fan], 1500);
  }
</script>

<section class="card">
  <header>
    <h2>{t('fans.title')}</h2>
    {#if heatbreak !== null}<span class="muted small num">{t('fans.heatbreak', { value: t('unit.percent', { value: heatbreak }) })}</span>{/if}
  </header>
  <div class="fans">
    {#each fans as fan (fan.id)}
      {@const shown = dragging[fan.id] ?? fan.value ?? 0}
      <div class="fan">
        <span class="small">{fan.label}</span>
        <input
          type="range"
          aria-label={fan.label}
          min={LIMITS.fanPercent.min}
          max={LIMITS.fanPercent.max}
          step="10"
          value={shown}
          style="--pct: {shown}%"
          disabled={!online}
          oninput={(e) => (dragging[fan.id] = Number((e.target as HTMLInputElement).value))}
          onchange={() => commit(fan.id)}
        />
        <b class="small pct num">{fan.value === null && dragging[fan.id] === undefined ? '—' : t('unit.percent', { value: shown })}</b>
      </div>
    {/each}
  </div>
</section>

<style>
  .fans {
    display: grid;
    grid-template-columns: minmax(min-content, 110px) minmax(0, 1fr) 44px;
    gap: 10px;
  }
  .fan {
    display: grid;
    grid-column: 1 / -1;
    grid-template-columns: subgrid;
    align-items: center;
  }
  .pct {
    text-align: right;
  }
  @media (max-width: 420px) {
    .fans {
      grid-template-columns: minmax(min-content, 84px) minmax(0, 1fr) 40px;
      gap: 8px;
    }
  }
</style>
