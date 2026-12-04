import { hasRole, type Role, type SessionUser } from '../../../shared/api.ts';

/**
 * The signed-in user, set by App.svelte. The server enforces roles on every
 * request; the UI only uses this to hide or disable what the user can't do.
 */
export const session = $state<{ user: SessionUser | null }>({ user: null });

export const can = (role: Role) => hasRole(session.user, role);
