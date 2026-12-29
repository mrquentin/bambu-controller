<script lang="ts" module>
  import type { Role } from '../../../shared/api.ts';
  import type { MessageKey } from '../lib/i18n.svelte';

  /**
   * Settings sections, grouped as in the side menu; `role` hides a group from
   * lesser accounts. `sso` only shows when OIDC sign-in is set up.
   */
  export const SETTINGS_GROUPS = [
    {
      label: 'settings.groupAccount',
      items: ['profile', 'password', 'two-factor', 'passkeys', 'sso', 'sessions', 'tokens', 'notifications'],
    },
    { label: 'settings.groupPreferences', items: ['appearance'] },
    { label: 'settings.groupAdmin', role: 'admin', items: ['users', 'invitations', 'sign-in', 'mail', 'channels', 'integrations', 'costs', 'backup', 'security'] },
  ] as const satisfies readonly { label: MessageKey; role?: Role; items: readonly string[] }[];

  export type SettingsSection = (typeof SETTINGS_GROUPS)[number]['items'][number];
</script>

<script lang="ts">
  import { onMount, untrack } from 'svelte';
  import type { SessionUser } from '../../../shared/api.ts';
  import { t } from '../lib/i18n.svelte';
  import { can, session } from '../lib/session.svelte';
  import { api } from '../lib/api';
  import Icon from '../components/Icon.svelte';
  import PageHeader from '../components/PageHeader.svelte';
  import SectionIcon from '../components/settings/SectionIcon.svelte';
  import { REPO_URL } from '../components/settings/links';
  import ApiTokens from '../components/settings/ApiTokens.svelte';
  import Appearance from '../components/settings/Appearance.svelte';
  import Backup from '../components/settings/Backup.svelte';
  import Costs from '../components/settings/Costs.svelte';
  import Integrations from '../components/settings/Integrations.svelte';
  import Invitations from '../components/settings/Invitations.svelte';
  import LoginPolicy from '../components/settings/LoginPolicy.svelte';
  import Passkeys from '../components/settings/Passkeys.svelte';
  import SingleSignOn from '../components/settings/SingleSignOn.svelte';
  import Mail from '../components/settings/Mail.svelte';
  import Profile from '../components/settings/Profile.svelte';
  import NotificationChannels from '../components/settings/NotificationChannels.svelte';
  import Notifications from '../components/settings/Notifications.svelte';
  import Password from '../components/settings/Password.svelte';
  import SecurityLog from '../components/settings/SecurityLog.svelte';
  import Sessions from '../components/settings/Sessions.svelte';
  import TwoFactor from '../components/settings/TwoFactor.svelte';
  import Users from '../components/settings/Users.svelte';

  let { section, user }: { section: string | undefined; user: SessionUser } = $props();

  const TITLES: Record<SettingsSection, MessageKey> = {
    profile: 'profile.title',
    password: 'settings.sectionPassword',
    'two-factor': 'twoFactor.title',
    passkeys: 'passkeys.title',
    sso: 'sso.title',
    sessions: 'settings.sessions',
    tokens: 'tokens.title',
    notifications: 'notif.title',
    appearance: 'settings.appearance',
    users: 'settings.users',
    invitations: 'settings.sectionInvitations',
    'sign-in': 'policy.title',
    mail: 'mail.title',
    channels: 'channels.title',
    integrations: 'integrations.title',
    costs: 'costs.title',
    backup: 'backup.title',
    security: 'settings.securityLog',
  };

  const groups = $derived(
    SETTINGS_GROUPS.filter((g) => !('role' in g) || can(g.role)).map((g) => ({
      ...g,
      items: g.items.filter((s: SettingsSection) => s !== 'sso' || session.oidc),
    })),
  );
  const allowed = $derived(groups.flatMap((g) => [...g.items]) as SettingsSection[]);
  /** The section asked for, if it exists and this account may see it. */
  const requested = $derived(allowed.includes(section as SettingsSection) ? (section as SettingsSection) : null);
  // Otherwise (none, unknown, or e.g. an admin section for another role) desktop shows the first section…
  const current = $derived<SettingsSection>(requested ?? allowed[0]!);

  /** Sections with tables, which get a wider column than forms. */
  const WIDE: ReadonlySet<SettingsSection> = new Set(['users', 'invitations', 'sessions', 'tokens', 'channels', 'security']);

  // …and phones show the list of sections (list → detail, with a back link).
  const phoneQuery = matchMedia('(max-width: 700px)');
  let phone = $state(phoneQuery.matches);
  $effect(() => {
    const update = () => (phone = phoneQuery.matches);
    phoneQuery.addEventListener('change', update);
    return () => phoneQuery.removeEventListener('change', update);
  });
  const showList = $derived(phone && !requested);

  // On a phone, each section (and the list) opens at the top, like a new page.
  $effect(() => {
    void section;
    if (phone) scrollTo(0, 0);
  });

  // Fade sections in once one was switched to; before that the page itself does.
  const first = untrack(() => section);
  let switched = $state(false);
  $effect.pre(() => {
    if (section !== first) switched = true;
  });

  let version = $state<string | null>(null);
  onMount(() => {
    api<{ version: string }>('/api/health').then((h) => (version = h.version)).catch(() => {});
  });
</script>

{#snippet about()}
  <p class="about muted small">
    <span title="Bambu Controller">{version ? t('settings.version', { version }) : 'Bambu Controller'}</span>
    <span aria-hidden="true">·</span>
    <a class="tap" href={REPO_URL} target="_blank" rel="noreferrer">{t('settings.source')}</a>
  </p>
{/snippet}

<div class="container settings" class:wide={!showList && WIDE.has(current)}>
  {#if showList}
    <PageHeader title={t('nav.settings')} />
    <nav class="list" aria-label={t('settings.sections')}>
      {#each groups as g}
        <div class="list-group">
          <h2 class="group-label">{t(g.label)}</h2>
          <ul>
            {#each g.items as s}
              <li>
                <a href="#/settings/{s}">
                  <span class="list-icon"><SectionIcon section={s} /></span>
                  <span class="list-name">{t(TITLES[s])}</span>
                  <Icon name="chevron-right" size={18} />
                </a>
              </li>
            {/each}
          </ul>
        </div>
      {/each}
    </nav>
    {@render about()}
  {:else}
    {#if phone}
      <!-- The section's own card heading names it; a second big title here would repeat it. -->
      <a class="back" href="#/settings"><Icon name="chevron-left" size={18} />{t('nav.settings')}</a>
    {:else}
      <PageHeader title={t('nav.settings')} />
    {/if}

    <div class="layout">
      {#if !phone}
        <nav class="sections" aria-label={t('settings.sections')}>
          {#each groups as g}
            <div class="group">
              <div class="group-label">{t(g.label)}</div>
              {#each g.items as s}
                <a href="#/settings/{s}" class:current={current === s} aria-current={current === s ? 'page' : undefined}>
                  <SectionIcon section={s} size={18} />
                  <span>{t(TITLES[s])}</span>
                </a>
              {/each}
            </div>
          {/each}
          {@render about()}
        </nav>
      {/if}

      <div class="content stack" class:switched>
        {#key current}
          {#if current === 'profile'}<Profile {user} />
          {:else if current === 'password'}<Password />
          {:else if current === 'two-factor'}<TwoFactor />
          {:else if current === 'passkeys'}<Passkeys />
          {:else if current === 'sso'}<SingleSignOn />
          {:else if current === 'sessions'}<Sessions />
          {:else if current === 'tokens'}<ApiTokens />
          {:else if current === 'notifications'}<Notifications />
          {:else if current === 'appearance'}<Appearance />
          {:else if current === 'users'}<Users {user} />
          {:else if current === 'invitations'}<Invitations />
          {:else if current === 'sign-in'}<LoginPolicy />
          {:else if current === 'mail'}<Mail />
          {:else if current === 'channels'}<NotificationChannels />
          {:else if current === 'integrations'}<Integrations />
          {:else if current === 'costs'}<Costs />
          {:else if current === 'backup'}<Backup />
          {:else if current === 'security'}<SecurityLog />
          {/if}
        {/key}
      </div>
    </div>
  {/if}
</div>

<style>
  .settings {
    display: flex;
    flex-direction: column;
    gap: 16px;
  }
  .layout {
    display: grid;
    grid-template-columns: 256px minmax(0, 1fr);
    gap: 32px;
    align-items: start;
  }
  /* Forms keep a readable width; sections with tables get more room. */
  .content {
    width: 100%;
    max-width: var(--page-form);
  }
  .content.switched > :global(:not(.modal-backdrop)) {
    --enter-y: 4px;
    animation: enter var(--dur-quick) var(--ease-out);
  }
  @media (prefers-reduced-motion: reduce) {
    .content.switched > :global(:not(.modal-backdrop)) {
      animation: none;
    }
  }
  .wide .content {
    max-width: 1280px;
  }

  /* ---------- Desktop: side menu ---------- */
  .sections {
    display: flex;
    flex-direction: column;
    gap: 16px;
    position: sticky;
    top: calc(var(--offline-banner-height, 0px) + 72px);
  }
  .group {
    display: flex;
    flex-direction: column;
    gap: 2px;
  }
  .group-label {
    margin: 0;
    font-size: 0.75rem;
    font-weight: 600;
    text-transform: uppercase;
    letter-spacing: 0.04em;
    color: var(--muted);
    padding: 0 10px 4px;
  }
  .sections a {
    display: flex;
    align-items: center;
    gap: 10px;
    padding: 7px 10px;
    border-radius: var(--radius-sm);
    color: var(--text);
  }
  .sections a :global(svg) {
    color: var(--muted);
  }
  .sections a:hover {
    background: var(--hover);
    text-decoration: none;
  }
  .sections a.current {
    background: var(--card-2);
    box-shadow: inset 3px 0 0 var(--accent);
    font-weight: 600;
  }
  .sections a.current :global(svg) {
    color: var(--accent);
  }
  .about {
    display: flex;
    flex-wrap: wrap;
    align-items: baseline;
    gap: 0 6px;
    margin: 0;
    padding: 12px 10px 0;
    border-top: 1px solid var(--border);
  }
  .about a {
    color: var(--muted);
    text-decoration: underline;
    text-underline-offset: 2px;
  }
  .about a:hover {
    color: var(--text);
  }

  /* ---------- Phone: list of sections, then one section with a back link ---------- */
  .list {
    display: flex;
    flex-direction: column;
    gap: 20px;
  }
  .list-group {
    display: flex;
    flex-direction: column;
    gap: 6px;
  }
  .list-group .group-label {
    padding: 0 4px;
  }
  .list ul {
    margin: 0;
    padding: 0;
    list-style: none;
    background: var(--card);
    border: 1px solid var(--border);
    border-radius: var(--radius);
    overflow: hidden;
  }
  .list li + li {
    border-top: 1px solid var(--border);
  }
  .list a {
    display: flex;
    align-items: center;
    gap: 12px;
    min-height: 52px;
    padding: 8px 12px;
    color: var(--text);
  }
  .list a:hover,
  .list a:active {
    background: var(--hover);
    text-decoration: none;
  }
  .list a > :global(svg:last-child) {
    color: var(--muted);
  }
  .list-icon {
    display: grid;
    place-items: center;
    width: 32px;
    height: 32px;
    flex: none;
    border-radius: var(--radius-sm);
    background: var(--card-2);
    color: var(--accent);
  }
  .list-name {
    flex: 1;
    min-width: 0;
    font-weight: 500;
  }
  .list + .about {
    justify-content: center;
    padding: 4px 4px 0;
    border-top: none;
  }
  .back {
    display: inline-flex;
    align-items: center;
    gap: 2px;
    align-self: flex-start;
    margin-left: -4px;
    margin-bottom: 8px;
    padding: 6px 8px 6px 2px;
    color: var(--muted);
    font-size: 0.9rem;
  }
  .back:hover {
    color: var(--text);
    text-decoration: none;
  }

  @media (max-width: 960px) {
    .layout {
      grid-template-columns: 200px minmax(0, 1fr);
      gap: 20px;
    }
  }
  @media (max-width: 700px) {
    .layout {
      grid-template-columns: minmax(0, 1fr);
    }
    .content,
    .content.switched > :global(:not(.modal-backdrop)) {
    --enter-y: 4px;
    animation: enter var(--dur-quick) var(--ease-out);
  }
  @media (prefers-reduced-motion: reduce) {
    .content.switched > :global(:not(.modal-backdrop)) {
      animation: none;
    }
  }
  .wide .content {
      max-width: none;
    }
  }
</style>


