<script lang="ts">
  import History from '../components/History.svelte';
  import PageHeader from '../components/PageHeader.svelte';
  import { t } from '../lib/i18n.svelte';
</script>

<div class="container stack">
  <PageHeader title={t('history.title')} />
  <History />
</div>
