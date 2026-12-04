import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  TOTP,
  base32Decode,
  base32Encode,
  hotp,
  matchTotp,
  newRecoveryCodes,
  newTotpSecret,
  normalizeRecoveryCode,
  otpauthUri,
  qrSvg,
  timeStep,
} from '../server/totp.ts';

describe('base32 (RFC 4648)', () => {
  it('encodes the RFC test vectors, without padding', () => {
    const vectors: [string, string][] = [
      ['', ''],
      ['f', 'MY'],
      ['fo', 'MZXQ'],
      ['foo', 'MZXW6'],
      ['foob', 'MZXW6YQ'],
      ['fooba', 'MZXW6YTB'],
      ['foobar', 'MZXW6YTBOI'],
    ];
    for (const [plain, encoded] of vectors) {
      assert.equal(base32Encode(Buffer.from(plain)), encoded);
      assert.equal(base32Decode(encoded).toString(), plain);
    }
  });

  it('decodes case-insensitively, ignoring spaces, dashes and padding', () => {
    assert.equal(base32Decode('mzxw 6ytb-oi======').toString(), 'foobar');
    assert.throws(() => base32Decode('MZ1W'), /Invalid base32/);
  });

  it('round-trips random keys', () => {
    for (let i = 0; i < 20; i++) {
      const secret = newTotpSecret();
      assert.match(secret, /^[A-Z2-7]{32}$/); // 20 bytes
      assert.equal(base32Encode(base32Decode(secret)), secret);
    }
  });
});

describe('HOTP (RFC 4226 appendix D)', () => {
  it('matches the reference values', () => {
    const key = Buffer.from('12345678901234567890');
    const expected = ['755224', '287082', '359152', '969429', '338314', '254676', '287922', '162583', '399871', '520489'];
    expected.forEach((code, counter) => assert.equal(hotp(key, counter), code));
  });
});

describe('TOTP (RFC 6238 appendix B)', () => {
  // 8 digits, 30 s steps; the seed length follows the hash.
  const seeds = {
    sha1: Buffer.from('12345678901234567890'),
    sha256: Buffer.from('12345678901234567890123456789012'),
    sha512: Buffer.from('1234567890123456789012345678901234567890123456789012345678901234'),
  };
  const vectors: [number, string, string, string][] = [
    [59, '94287082', '46119246', '90693936'],
    [1111111109, '07081804', '68084774', '25091201'],
    [1111111111, '14050471', '67062674', '99943326'],
    [1234567890, '89005924', '91819424', '93441116'],
    [2000000000, '69279037', '90698825', '38618901'],
    [20000000000, '65353130', '77737706', '47863826'],
  ];

  for (const [seconds, sha1, sha256, sha512] of vectors) {
    it(`T = ${seconds}`, () => {
      const step = timeStep(seconds * 1000);
      assert.equal(hotp(seeds.sha1, step, 8, 'sha1'), sha1);
      assert.equal(hotp(seeds.sha256, step, 8, 'sha256'), sha256);
      assert.equal(hotp(seeds.sha512, step, 8, 'sha512'), sha512);
    });
  }

  it('6-digit codes are the last 6 digits of the same value', () => {
    assert.equal(hotp(seeds.sha1, timeStep(59_000)), '287082');
  });
});

describe('matching codes', () => {
  const secret = base32Encode(Buffer.from('12345678901234567890'));
  const key = base32Decode(secret);
  const now = 1_111_111_111_000;
  const step = timeStep(now);
  const at = (s: number) => hotp(key, s);

  it('accepts the current step and one step either side', () => {
    assert.equal(matchTotp(secret, at(step), now), step);
    assert.equal(matchTotp(secret, at(step - 1), now), step - 1);
    assert.equal(matchTotp(secret, at(step + 1), now), step + 1);
  });

  it('refuses codes two steps away, malformed codes and other keys', () => {
    assert.equal(matchTotp(secret, at(step - 2), now), null);
    assert.equal(matchTotp(secret, at(step + 2), now), null);
    assert.equal(matchTotp(secret, at(step).slice(1), now), null);
    assert.equal(matchTotp(secret, `${at(step)}0`, now), null);
    assert.equal(matchTotp(secret, 'abcdef', now), null);
    assert.equal(matchTotp(newTotpSecret(), at(step), now), null);
  });

  it('refuses a step already used, and older ones (no replay)', () => {
    assert.equal(matchTotp(secret, at(step), now, step), null);
    assert.equal(matchTotp(secret, at(step - 1), now, step), null);
    assert.equal(matchTotp(secret, at(step + 1), now, step), step + 1);
  });
});

describe('enrollment helpers', () => {
  it('builds an otpauth:// URI authenticator apps understand', () => {
    const uri = new URL(otpauthUri('JBSWY3DPEHPK3PXP', 'alice@example.com'));
    assert.equal(uri.protocol, 'otpauth:');
    assert.equal(uri.host, 'totp');
    assert.equal(decodeURIComponent(uri.pathname), '/Bambu Controller:alice@example.com');
    assert.equal(uri.searchParams.get('secret'), 'JBSWY3DPEHPK3PXP');
    assert.equal(uri.searchParams.get('issuer'), TOTP.issuer);
    assert.equal(uri.searchParams.get('digits'), '6');
    assert.equal(uri.searchParams.get('period'), '30');
    assert.ok(!uri.href.includes('+'), 'spaces are %20, not +');
  });

  it('renders the URI as an SVG QR code', () => {
    const svg = qrSvg(otpauthUri(newTotpSecret(), 'someone-with-a-long-name'));
    assert.match(svg, /^<svg[^>]+viewBox="0 0 \d+ \d+"/);
    assert.ok(!/<script|on\w+=/i.test(svg));
  });

  it('makes 10 distinct recovery codes that normalize case- and dash-insensitively', () => {
    const codes = newRecoveryCodes();
    assert.equal(codes.length, 10);
    assert.equal(new Set(codes).size, 10);
    for (const code of codes) {
      assert.match(code, /^[A-Z2-9]{4}-[A-Z2-9]{4}-[A-Z2-9]{4}$/);
      assert.equal(normalizeRecoveryCode(` ${code.toLowerCase().replace(/-/g, ' ')} `), code.replace(/-/g, ''));
    }
    assert.equal(normalizeRecoveryCode('ABCD-EFGH-JKL'), null);
    assert.equal(normalizeRecoveryCode('ABCD-EFGH-JKL0'), null); // 0 isn't in the alphabet
  });
});
