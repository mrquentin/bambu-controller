/**
 * The navigation dock on the right. On wide screens it is either expanded
 * (labels and the printer list) or collapsed to an icon rail, remembered per
 * browser; on phones it is a drawer over the page, closed after navigating.
 */
const STORAGE_KEY = 'dock';
export const PHONE = '(max-width: 700px)';

function stored(): boolean {
  try {
    return localStorage.getItem(STORAGE_KEY) !== 'collapsed';
  } catch {
    return true;
  }
}

export const dock = $state({ expanded: stored(), drawer: false });

export function toggleDock() {
  if (matchMedia(PHONE).matches) {
    dock.drawer = !dock.drawer;
    return;
  }
  dock.expanded = !dock.expanded;
  try {
    localStorage.setItem(STORAGE_KEY, dock.expanded ? 'expanded' : 'collapsed');
  } catch {}
}
