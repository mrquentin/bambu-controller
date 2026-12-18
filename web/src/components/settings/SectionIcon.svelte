<!--
  Icon of a settings section, for the section list. Uses the shared icon set
  where it has one; the rest are drawn here in the same style (24×24, outlines,
  1.8 stroke, round caps).
-->
<script lang="ts" module>
  import type { IconName } from '../Icon.svelte';

  const OWN = {
    user: 'M12 4a4 4 0 1 0 0 8 4 4 0 0 0 0-8zM4.5 20.5c0-3.9 3.4-6.5 7.5-6.5s7.5 2.6 7.5 6.5',
    users: 'M9 4.5a3.5 3.5 0 1 0 0 7 3.5 3.5 0 0 0 0-7zM2.5 20c0-3.5 2.9-5.8 6.5-5.8s6.5 2.3 6.5 5.8M15.5 4.8a3.5 3.5 0 0 1 0 6.4M18 14.6c2.1.7 3.5 2.6 3.5 5.4',
    'user-plus': 'M10 4a4 4 0 1 0 0 8 4 4 0 0 0 0-8zM3 20.5c0-3.9 3.1-6.5 7-6.5 1.4 0 2.7.3 3.8.9M19 14v6M16 17h6',
    shield: 'M12 3l7.5 3v5.5c0 4.6-3.2 8.2-7.5 9.5-4.3-1.3-7.5-4.9-7.5-9.5V6zM8.8 12l2.2 2.2 4.2-4.4',
    fingerprint:
      'M6.2 6.5A8 8 0 0 1 20 12v1.5M4 12a8 8 0 0 1 .7-3.3M8.5 20.5c-.9-1.6-1.5-3.6-1.5-6V12a5 5 0 0 1 10 0v2c0 1.2-.1 2.4-.4 3.5M12 12v2.5c0 2.6.8 4.9 2.1 6.8M4.5 16.5c.5.1 1 .1 1.5 0M19.4 18.5c-.3 1-.7 1.9-1.2 2.7',
    link: 'M10 14a4 4 0 0 0 5.7 0l3.3-3.3a4 4 0 0 0-5.7-5.7l-1.2 1.2M14 10a4 4 0 0 0-5.7 0L5 13.3A4 4 0 0 0 10.7 19l1.2-1.2',
    code: 'M8.5 7L3.5 12l5 5M15.5 7l5 5-5 5M13.5 4.5l-3 15',
    lock: 'M5.5 10.5h13v10h-13zM8 10.5V7.5a4 4 0 0 1 8 0v3M12 14.5v2.5',
    mail: 'M3.5 5.5h17v13h-17zM3.5 6.5l8.5 6.5 8.5-6.5',
    send: 'M21 3L10.5 13.5M21 3l-6.5 18-4-7.5-7.5-4z',
    plug: 'M9 3v5M15 3v5M6 8h12v3.5a6 6 0 0 1-12 0zM12 17.5V21',
    coins: 'M9 4.5c3.6 0 6.5 1.3 6.5 3S12.6 10.5 9 10.5 2.5 9.2 2.5 7.5 5.4 4.5 9 4.5zM2.5 7.5v4c0 1.7 2.9 3 6.5 3M2.5 11.5v4c0 1.7 2.9 3 6.5 3M15 12.5c3.6 0 6.5 1.3 6.5 3s-2.9 3-6.5 3-6.5-1.3-6.5-3 2.9-3 6.5-3zM8.5 15.5v3c0 1.7 2.9 3 6.5 3s6.5-1.3 6.5-3v-3',
    archive: 'M3 4.5h18v4H3zM4.5 8.5v11h15v-11M10 12.5h4',
    list: 'M9 6h11M9 12h11M9 18h11M4.5 6h.01M4.5 12h.01M4.5 18h.01',
  } as const;

  type Own = keyof typeof OWN;

  /** Each section's icon: a shared one, or one of OWN. */
  export const SECTION_ICONS: Record<string, IconName | Own> = {
    profile: 'user',
    password: 'key',
    'two-factor': 'shield',
    passkeys: 'fingerprint',
    sso: 'link',
    sessions: 'monitor',
    tokens: 'code',
    notifications: 'bell',
    appearance: 'sun',
    users: 'users',
    invitations: 'user-plus',
    'sign-in': 'lock',
    mail: 'mail',
    channels: 'send',
    integrations: 'plug',
    costs: 'coins',
    backup: 'archive',
    security: 'list',
  };
</script>

<script lang="ts">
  import Icon from '../Icon.svelte';

  let { section, size = 20 }: { section: string; size?: number } = $props();

  const name = $derived(SECTION_ICONS[section] ?? 'settings');
</script>

{#if name in OWN}
  <svg
    class="icon"
    width={size}
    height={size}
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    stroke-width="1.8"
    stroke-linecap="round"
    stroke-linejoin="round"
    aria-hidden="true"><path d={OWN[name as Own]} /></svg
  >
{:else}
  <Icon name={name as IconName} {size} />
{/if}

<style>
  .icon {
    flex: none;
    display: block;
  }
</style>
