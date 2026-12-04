import { hasRole, type Role, type SessionUser } from '../../../shared/api.ts';

/**
 * The signed-in user, set by App.svelte. The server enforces roles on every
 * request; the UI only uses this to hide or disable what the user can't do.
 */
export const session = $state<{
  user: SessionUser | null;
  mail: boolean;
  proxy: boolean;
  oidc: string | null;
  refresh: () => Promise<void>;
}>({
  user: null,
  /** Email is set up on the server (AuthState.mail). */
  mail: false,
  /** Signed in by the reverse proxy (AuthState.proxy). */
  proxy: false,
  /** OIDC sign-in is set up: its button label (AuthState.oidc). */
  oidc: null,
  /** Reload the signed-in user (after changing one's own email, …). */
  refresh: async () => {},
});

export const can = (role: Role) => hasRole(session.user, role);
