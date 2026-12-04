<script lang="ts">
  import { LOCALES, LOCALE_NAMES, i18n, setLocale, t, type LocaleChoice } from '../../lib/i18n.svelte';
  import ThemeSwitcher from '../ThemeSwitcher.svelte';
</script>

<section class="card stack">
  <header style="margin:0"><h2>{t('settings.appearance')}</h2></header>
  <label class="field">
    {t('settings.language')}
    <select value={i18n.choice} onchange={(e) => setLocale(e.currentTarget.value as LocaleChoice)}>
      <option value="auto">{t('settings.languageAuto')}</option>
      {#each LOCALES as l}<option value={l} lang={l}>{LOCALE_NAMES[l]}</option>{/each}
    </select>
  </label>
  <div class="field">
    {t('theme.label')}
    <div><ThemeSwitcher /></div>
  </div>
  <p class="muted small" style="margin:0">{t('settings.appearanceHint')}</p>
</section>

<style>
  .field select {
    max-width: 320px;
  }
</style>
