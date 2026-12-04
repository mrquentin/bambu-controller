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
  import { onMount } from 'svelte';
  import type { SessionUser } from '../../../shared/api.ts';
  import { t } from '../lib/i18n.svelte';
  import { can, session } from '../lib/session.svelte';
  import { api } from '../lib/api';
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
  // Unknown or not allowed (e.g. an admin section for another role): the first section.
  const current = $derived<SettingsSection>(allowed.includes(section as SettingsSection) ? (section as SettingsSection) : allowed[0]!);

  let version = $state<string | null>(null);
  onMount(() => {
    api<{ version: string }>('/api/health').then((h) => (version = h.version)).catch(() => {});
  });
</script>

<div class="container">
  <div class="stack" style="gap:0">
    <nav class="crumbs" aria-label={t('common.breadcrumb')}><a href="#/">{t('nav.printers')}</a><span>›</span></nav>
    <h1>{t('nav.settings')}</h1>
  </div>

  <div class="layout">
    <nav class="sections" aria-label={t('settings.sections')}>
      {#each groups as g}
        <div class="group">
          <div class="group-label">{t(g.label)}</div>
          {#each g.items as s}
            <a href="#/settings/{s}" class:current={current === s} aria-current={current === s ? 'page' : undefined}>{t(TITLES[s])}</a>
          {/each}
        </div>
      {/each}
      <div class="about muted small">
        Bambu Controller {version ? `v${version}` : ''}<br />
        <a href="https://github.com/mrquentin/bambu-controller" target="_blank" rel="noreferrer">{t('settings.source')}</a>
      </div>
    </nav>

    <div class="content stack">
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
      <p class="about-bottom muted small">
        Bambu Controller {version ? `v${version}` : ''} ·
        <a href="https://github.com/mrquentin/bambu-controller" target="_blank" rel="noreferrer">{t('settings.source')}</a>
      </p>
    </div>
  </div>
</div>

<style>
  .layout {
    display: grid;
    grid-template-columns: 220px minmax(0, 1fr);
    gap: 24px;
    align-items: start;
    margin-top: 16px;
    max-width: 1080px;
  }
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
    font-size: 0.75rem;
    font-weight: 600;
    text-transform: uppercase;
    letter-spacing: 0.04em;
    color: var(--muted);
    padding: 0 10px 4px;
  }
  .sections a {
    display: block;
    padding: 7px 10px;
    border-radius: var(--radius-sm);
    color: var(--text);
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
  .about {
    padding: 0 10px;
  }
  .about-bottom {
    display: none;
    text-align: center;
  }
  .about a {
    display: inline;
    padding: 0;
    color: var(--muted);
  }
  .about a:hover {
    background: none;
    text-decoration: underline;
  }

  /* Phones and small tablets: the menu becomes a scrollable row of tabs above the content. */
  @media (max-width: 800px) {
    .layout {
      grid-template-columns: minmax(0, 1fr);
      gap: 12px;
    }
    .sections {
      position: static;
      flex-direction: row;
      gap: 4px;
      overflow-x: auto;
      scrollbar-width: none;
      border-bottom: 1px solid var(--border);
    }
    .group {
      flex-direction: row;
    }
    .group-label,
    .about {
      display: none;
    }
    .about-bottom {
      display: block;
    }
    .sections a {
      white-space: nowrap;
      border-radius: 0;
      padding: 10px 12px;
      border-bottom: 2px solid transparent;
      margin-bottom: -1px;
    }
    .sections a.current {
      background: none;
      box-shadow: none;
      border-bottom-color: var(--accent);
    }
  }
</style>
