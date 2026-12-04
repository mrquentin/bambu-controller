<script lang="ts">
  import type { SessionUser } from '../../../shared/api.ts';
  import { t } from '../lib/i18n.svelte';
  import { session } from '../lib/session.svelte';
  import { passkeysSupported } from '../lib/webauthn';
  import Passkeys from '../components/settings/Passkeys.svelte';
  import TwoFactor from '../components/settings/TwoFactor.svelte';

  /**
   * The two-factor policy applies to this account and it has no second factor
   * yet: the session can only set one up (an authenticator app or a passkey),
   * then the app opens as usual.
   */
  let { user, onLogout }: { user: SessionUser; onLogout: () => void } = $props();

  /** Reload the session: once a second factor exists, the rest of the app opens. */
  const done = () => session.refresh();
</script>

<div class="container narrow stack">
  <div class="row">
    <img src="/favicon.svg" alt="" width="36" height="36" />
    <div>
      <h1>{t('require2fa.title')}</h1>
      <div class="muted small">{t('require2fa.signedInAs', { name: user.username })}</div>
    </div>
  </div>
  <div class="alert info">{t('require2fa.intro')}</div>
  {#if passkeysSupported()}<Passkeys onChange={done} />{/if}
  <TwoFactor onChange={done} />
  <div><button class="ghost" onclick={onLogout}>{t('nav.logout')}</button></div>
</div>

<style>
  .narrow {
    max-width: 720px;
    margin: 0 auto;
    padding-top: 32px;
  }
</style>
