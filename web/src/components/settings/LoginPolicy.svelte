<script lang="ts">
  import { onMount } from 'svelte';
  import { TWO_FACTOR_POLICIES, type LoginPolicy, type LoginPolicyInfo, type TwoFactorPolicy } from '../../../../shared/api.ts';
  import { api } from '../../lib/api';
  import { t } from '../../lib/i18n.svelte';
  import { orToast, toast, toastError } from '../../lib/toast.svelte';
  import SetupHelp from './SetupHelp.svelte';

  /** Admins: which roles must use two-factor authentication, and how OIDC sign-in is set up (environment, read-only). */
  let info = $state<LoginPolicyInfo | null>(null);
  let choice = $state<TwoFactorPolicy>('none');
  let busy = $state(false);

  onMount(async () => {
    info = await orToast(api<LoginPolicyInfo>('/api/auth/policy'), null);
    if (info) choice = info.requireTwoFactor;
  });

  async function save(event: SubmitEvent) {
    event.preventDefault();
    busy = true;
    try {
      const saved = await api<LoginPolicy>('/api/auth/policy', { method: 'PUT', body: { requireTwoFactor: choice } });
      info = { ...info!, ...saved };
      toast(t('policy.saved'), 'success');
    } catch (err) {
      toastError(err);
    } finally {
      busy = false;
    }
  }
</script>

<section class="card stack">
  <header style="margin:0"><h2>{t('policy.twoFactorTitle')}</h2></header>
  <p class="muted small" style="margin:0">{t('policy.twoFactorIntro')}</p>
  {#if !info}
    <p class="muted">{t('common.loading')}</p>
  {:else}
    <form class="stack" onsubmit={save}>
      <fieldset class="stack">
        <legend class="visually-hidden">{t('policy.twoFactorTitle')}</legend>
        {#each TWO_FACTOR_POLICIES as p}
          <label class="choice">
            <input type="radio" name="require-2fa" value={p} bind:group={choice} />
            <span>
              <strong>{t(`policy.require.${p}`)}</strong>
              <span class="muted small">{t(`policy.require.${p}.hint`)}</span>
            </span>
          </label>
        {/each}
      </fieldset>
      <p class="muted small" style="margin:0">{t('policy.twoFactorHow')}</p>
      <div class="row">
        <button class="primary" disabled={busy || choice === info.requireTwoFactor}>{t('common.save')}</button>
        {#if choice === info.requireTwoFactor}<span class="muted small">{t('policy.unchanged')}</span>{/if}
      </div>
    </form>
  {/if}
</section>

<section class="card stack">
  <header style="margin:0">
    <h2>{t('policy.oidcTitle')}</h2>
    {#if info}<span class="badge {info.oidc ? 'tone-ok' : 'tone-muted'}">{info.oidc ? t('twoFactor.on') : t('twoFactor.off')}</span>{/if}
  </header>
  {#if info?.oidc}
    <dl class="small">
      <dt>{t('policy.oidcIssuer')}</dt>
      <dd class="mono">{info.oidc.issuer}</dd>
      <dt>{t('policy.oidcRedirect')}</dt>
      <dd class="mono">{info.oidc.redirectUri}</dd>
      <dt>{t('policy.oidcButton')}</dt>
      <dd>{t('login.withOidc', { label: info.oidc.label })}</dd>
      <dt>{t('policy.oidcAccounts')}</dt>
      <dd>
        {info.oidc.autoCreate ? t('policy.oidcAutoCreate', { role: t(`role.${info.oidc.defaultRole}`) }) : t('policy.oidcLinkOnly')}
        {#if info.oidc.groups}· {t('policy.oidcGroups')}{/if}
      </dd>
      <dt>{t('policy.oidcSecondFactor')}</dt>
      <dd>{info.oidc.twoFactor === 'provider' ? t('policy.oidc2faProvider') : t('policy.oidc2faLocal')}</dd>
    </dl>
  {:else if info}
    <p class="muted small" style="margin:0">{t('policy.oidcOff')}</p>
    <SetupHelp guide="single-sign-on-with-openid-connect-oidc">
      <p>{t('policy.oidcSetup')}</p>
    </SetupHelp>
  {/if}
</section>

<style>
  fieldset {
    border: none;
    margin: 0;
    padding: 0;
    gap: 8px;
  }
  .choice {
    display: flex;
    gap: 12px;
    align-items: flex-start;
    padding: 10px 12px;
    border: 1px solid var(--border);
    border-radius: var(--radius-sm);
    cursor: pointer;
    transition: border-color 0.12s, background 0.12s;
  }
  .choice:hover {
    border-color: var(--hover-border);
  }
  .choice:has(input:checked) {
    border-color: var(--accent);
    background: color-mix(in srgb, var(--accent) 8%, transparent);
  }
  .choice input {
    width: 18px;
    height: 18px;
    margin: 1px 0 0;
  }
  .choice > span {
    display: flex;
    flex-direction: column;
  }
  dl {
    display: grid;
    grid-template-columns: max-content minmax(0, 1fr);
    gap: 6px 16px;
    margin: 0;
  }
  dt {
    color: var(--muted);
  }
  dd {
    margin: 0;
    overflow-wrap: anywhere;
  }
  @media (max-width: 600px) {
    dl {
      grid-template-columns: minmax(0, 1fr);
    }
    dd {
      margin-bottom: 6px;
    }
  }
</style>
