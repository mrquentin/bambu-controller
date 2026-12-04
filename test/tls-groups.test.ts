import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import tls from 'node:tls';
import { describe, it } from 'node:test';
import selfsigned from 'selfsigned';
import { transportOptions } from '../server/mail.ts';
import { HYBRID_PQ_GROUP, groupsSupported, keyExchangeOptions } from '../server/tls-groups.ts';

/** Handshake against a server using the app's groups, with a client that offers only `clientGroups`. */
async function handshake(clientGroups: string, maxVersion: tls.SecureVersion = 'TLSv1.3') {
  const pems = await selfsigned.generate([{ name: 'commonName', value: 'localhost' }], { keySize: 2048 });
  const server = tls.createServer({ key: pems.private, cert: pems.cert, minVersion: 'TLSv1.2', ...keyExchangeOptions() }, (s) => s.end());
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  try {
    return await new Promise<string | null>((resolve, reject) => {
      const socket = tls.connect({ host: '127.0.0.1', port, servername: 'localhost', ca: [pems.cert], ecdhCurve: clientGroups, maxVersion }, () => {
        const version = socket.getProtocol();
        socket.destroy();
        resolve(version);
      });
      socket.on('error', reject);
    });
  } finally {
    server.close();
  }
}

describe('TLS key exchange', () => {
  it('this runtime supports the hybrid post-quantum group', () => {
    // The Docker image and CI use Node 24 with OpenSSL >= 3.5. If this fails,
    // the app silently falls back to classical key exchange.
    assert.ok(groupsSupported(HYBRID_PQ_GROUP), `OpenSSL ${process.versions.openssl} lacks ${HYBRID_PQ_GROUP}`);
    assert.match(keyExchangeOptions().ecdhCurve ?? '', new RegExp(`^${HYBRID_PQ_GROUP}:`));
  });

  it('negotiates X25519MLKEM768 with a client that offers only that group', async () => {
    assert.equal(await handshake(HYBRID_PQ_GROUP), 'TLSv1.3');
  });

  it('still accepts classical-only clients, including TLS 1.2', async () => {
    assert.equal(await handshake('X25519'), 'TLSv1.3');
    assert.equal(await handshake('P-256', 'TLSv1.2'), 'TLSv1.2');
  });

  it('SMTP offers the same groups', () => {
    const o = transportOptions({ host: 'h', port: 587, tls: 'auto', user: null, password: null, from: 'f@example.test' });
    assert.equal(o.tls.ecdhCurve, keyExchangeOptions().ecdhCurve);
  });
});
