import tls from 'node:tls';
import { log } from './log.ts';

/**
 * TLS key-exchange groups for the connections this app terminates or opens
 * itself (built-in HTTPS, SMTP).
 *
 * X25519MLKEM768 is the hybrid post-quantum group (X25519 + ML-KEM-768,
 * FIPS 203) offered by current browsers. It protects recorded traffic against
 * "harvest now, decrypt later" by a future quantum computer; the classical
 * groups stay as fallbacks for older peers and TLS 1.2. Requires a Node.js
 * built with OpenSSL >= 3.5; otherwise OpenSSL's defaults are kept.
 */
export const HYBRID_PQ_GROUP = 'X25519MLKEM768';
const PREFERRED = `${HYBRID_PQ_GROUP}:X25519:P-256:P-384`;

/** True when this runtime's OpenSSL accepts `groups` as an ecdhCurve list. */
export function groupsSupported(groups: string): boolean {
  try {
    tls.createSecureContext({ ecdhCurve: groups });
    return true;
  } catch {
    return false;
  }
}

let cached: { ecdhCurve?: string } | undefined;

/** `{ ecdhCurve }` to spread into TLS options, or `{}` when hybrid groups are unavailable. */
export function keyExchangeOptions(): { ecdhCurve?: string } {
  if (cached) return cached;
  if (groupsSupported(PREFERRED)) return (cached = { ecdhCurve: PREFERRED });
  log.warn(
    `TLS: this Node.js/OpenSSL (${process.versions.openssl}) does not support ${HYBRID_PQ_GROUP}; ` +
      'using classical key exchange only. Upgrade to a Node.js built with OpenSSL >= 3.5 for post-quantum protection.',
  );
  return (cached = {});
}
