<script lang="ts" module>
  /** 24×24 stroke icons (currentColor, 1.8 stroke, round caps), drawn for this app.
      Add new ones in the same style: outlines only, no fills, ~2px inset from the edges. */
  const PATHS = {
    printer: 'M6 3h12v6H6zM4 9h16v9H4zM8 18v3h8v-3M7 13h4',
    history: 'M3 12a9 9 0 1 0 3-6.7M3 4v5h5M12 7v5l3 2',
    spool: 'M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18zM12 9a3 3 0 1 0 0 6 3 3 0 0 0 0-6zM12 3v6M12 15v6M3 12h6M15 12h6',
    film: 'M4 5h16v14H4zM8 5v14M16 5v14M4 9h4M4 15h4M16 9h4M16 15h4M11 10l3 2-3 2z',
    settings:
      'M12 9a3 3 0 1 0 0 6 3 3 0 0 0 0-6zM19.4 15a1.7 1.7 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-2.9 1.2V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-2.9-1.2l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1A1.7 1.7 0 0 0 3 15H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.2-2.9l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1A1.7 1.7 0 0 0 10 3.1V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 2.9 1.2l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0 1.2 2.9H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1z',
    dock: 'M3 4h18v16H3zM9 4v16',
    close: 'M6 6l12 12M18 6L6 18',
    plus: 'M12 5v14M5 12h14',
    image: 'M4 5h16v14H4zM4 16l5-5 4 4 3-3 4 4M15 9h.01',
    folder: 'M3 6a1 1 0 0 1 1-1h5l2 2h9a1 1 0 0 1 1 1v10a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1z',
    file: 'M6 3h8l4 4v14H6zM14 3v4h4',
    library: 'M4 4h4v16H4zM10 4h4v16h-4zM15.5 5.2l3.9-1 3.6 15.6-3.9.9z',
    // Playback / job control
    play: 'M7 4.5v15l12.5-7.5z',
    pause: 'M7 5h3v14H7zM14 5h3v14h-3z',
    stop: 'M7 6h10a1 1 0 0 1 1 1v10a1 1 0 0 1-1 1H7a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1z',
    // Printer state
    lightbulb: 'M9.5 18h5M10.5 21h3M12 3a6 6 0 0 0-3.6 10.8c.7.5 1.1 1.3 1.1 2.1v.1h5v-.1c0-.8.4-1.6 1.1-2.1A6 6 0 0 0 12 3z',
    droplet: 'M12 3.5C9 7.5 6 10.7 6 14a6 6 0 0 0 12 0c0-3.3-3-6.5-6-10.5z',
    thermometer: 'M14 13.8V4.5a2 2 0 0 0-4 0v9.3a4 4 0 1 0 4 0zM12 9v8',
    fan: 'M12 12C10.8 9.7 10.2 6.3 12.5 4 14.4 2.2 17.5 3.6 17.2 6.2 16.8 8.9 14.3 10.6 12 12zM12 12C14.6 12.1 17.9 13.3 18.7 16.4 19.3 18.9 16.5 21 14.4 19.4 12.3 17.7 12.1 14.7 12 12zM12 12C10.6 14.2 8 16.4 4.8 15.6 2.3 14.9 2 11.4 4.4 10.4 6.9 9.4 9.6 10.7 12 12z',
    camera:
      'M4 7h3.5L9 4.5h6L16.5 7H20a1 1 0 0 1 1 1v11a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V8a1 1 0 0 1 1-1zM12 9.5a4 4 0 1 0 0 8 4 4 0 0 0 0-8z',
    video: 'M3 6.5h12v11H3zM15 10.5l6-3.5v10l-6-3.5',
    expand: 'M4 9V4h5M15 4h5v5M20 15v5h-5M9 20H4v-5',
    external: 'M14 4h6v6M20 4l-9 9M18 14v5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h5',
    ethernet: 'M4 9h16v8H4zM8 17v3M16 17v3M12 17v3M7 9V6h10v3',
    // Directions
    'chevron-up': 'M6 15l6-6 6 6',
    'chevron-down': 'M6 9l6 6 6-6',
    'chevron-left': 'M15 6l-6 6 6 6',
    'chevron-right': 'M9 6l6 6-6 6',
    'arrow-right': 'M5 12h14M13 6l6 6-6 6',
    home: 'M3 11l9-7.5 9 7.5M5.5 9.5V20h13V9.5M10 20v-5h4v5',
    // Actions
    pencil: 'M4 20l1-4.5L15.5 5a2.1 2.1 0 0 1 3 3L8 18.5zM13.5 7l3 3',
    trash: 'M4 7h16M10 3.5h4M6 7l1 13h10l1-13M10 11v5.5M14 11v5.5',
    refresh: 'M20 11a8 8 0 0 0-14.3-4.3L4 8.5M4 4v4.5h4.5M4 13a8 8 0 0 0 14.3 4.3l1.7-1.8M20 20v-4.5h-4.5',
    upload: 'M12 15V4M7 9l5-5 5 5M4 15v4a1 1 0 0 0 1 1h14a1 1 0 0 0 1-1v-4',
    download: 'M12 4v11M7 10l5 5 5-5M4 15v4a1 1 0 0 0 1 1h14a1 1 0 0 0 1-1v-4',
    more: 'M5 11a1 1 0 1 0 0 2 1 1 0 0 0 0-2zM12 11a1 1 0 1 0 0 2 1 1 0 0 0 0-2zM19 11a1 1 0 1 0 0 2 1 1 0 0 0 0-2z',
    // Theme
    sun: 'M12 8a4 4 0 1 0 0 8 4 4 0 0 0 0-8zM12 2.5v2M12 19.5v2M2.5 12h2M19.5 12h2M5.3 5.3l1.4 1.4M17.3 17.3l1.4 1.4M5.3 18.7l1.4-1.4M17.3 6.7l1.4-1.4',
    moon: 'M20 14.5A8 8 0 1 1 9.5 4a6.5 6.5 0 0 0 10.5 10.5z',
    monitor: 'M3 4.5h18v12H3zM8 20.5h8M12 16.5v4',
    // Misc
    info: 'M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18zM12 11v5.5M12 7.8h.01',
    bell: 'M6 16v-5a6 6 0 0 1 12 0v5l1.5 2h-15zM10 20.5a2 2 0 0 0 4 0',
    key: 'M7.5 10.5a4 4 0 1 0 0 8 4 4 0 0 0 0-8zM10.3 11.7L20 2M16.5 5.5l3 3M14 8l2.5 2.5',
    logout: 'M10 4H6a1 1 0 0 0-1 1v14a1 1 0 0 0 1 1h4M15 8l4 4-4 4M19 12H9.5',
    search: 'M10.5 4a6.5 6.5 0 1 0 0 13 6.5 6.5 0 0 0 0-13zM15.3 15.3L20 20',
  } as const;
  export type IconName = keyof typeof PATHS;
</script>

<script lang="ts">
  let { name, size = 20 }: { name: IconName; size?: number } = $props();
</script>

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
  aria-hidden="true"><path d={PATHS[name]} /></svg>

<style>
  .icon {
    flex: none;
    display: block;
  }
</style>
