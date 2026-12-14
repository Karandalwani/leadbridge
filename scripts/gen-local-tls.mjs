/**
 * Zero-dependency localhost TLS CA + server certificate generator for testing
 * LeadBridge TLS trust-anchor pinning (`ENABLE_LOCAL_TLS=1`) completely for free.
 *
 * Outputs into `.data/tls/`:
 *   - `ca.cert.pem`, `ca.key.pem`
 *   - `server.cert.pem`, `server.key.pem`
 */

import { generateKeyPairSync, createSign, createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');
const outDir = path.join(rootDir, '.data', 'tls');

function derLen(len) {
  if (len < 0x80) return Buffer.from([len]);
  const bytes = [];
  let v = len;
  while (v > 0) {
    bytes.unshift(v & 0xff);
    v >>= 8;
  }
  return Buffer.from([0x80 | bytes.length, ...bytes]);
}

function derWrap(tag, ...parts) {
  const body = Buffer.concat(parts);
  return Buffer.concat([Buffer.from([tag]), derLen(body.length), body]);
}

const seq = (...parts) => derWrap(0x30, ...parts);
const set = (...parts) => derWrap(0x31, ...parts);
const explicit = (ctxTag, ...parts) => derWrap(0xa0 | ctxTag, ...parts);
const octet = (buf) => derWrap(0x04, buf);
const utf8 = (str) => derWrap(0x0c, Buffer.from(str, 'utf8'));
const intBuf = (buf) => {
  let b = buf;
  if (b.length === 0) b = Buffer.from([0]);
  if (b[0] & 0x80) b = Buffer.concat([Buffer.from([0]), b]);
  return derWrap(0x02, b);
};
const intNum = (n) => {
  if (n === 0) return intBuf(Buffer.from([0]));
  const bytes = [];
  let v = n;
  while (v > 0) {
    bytes.unshift(v & 0xff);
    v >>= 8;
  }
  return intBuf(Buffer.from(bytes));
};
const bitString = (buf) => derWrap(0x03, Buffer.concat([Buffer.from([0]), buf]));
const boolTrue = () => derWrap(0x01, Buffer.from([0xff]));

function oid(dotStr) {
  const parts = dotStr.split('.').map(Number);
  const out = [parts[0] * 40 + parts[1]];
  for (let i = 2; i < parts.length; i++) {
    let v = parts[i];
    if (v === 0) {
      out.push(0);
      continue;
    }
    const enc = [];
    while (v > 0) {
      enc.unshift(v & 0x7f);
      v >>= 7;
    }
    for (let j = 0; j < enc.length - 1; j++) enc[j] |= 0x80;
    out.push(...enc);
  }
  return derWrap(0x06, Buffer.from(out));
}

function utcTime(date) {
  const pad = (n) => String(n).padStart(2, '0');
  const yy = String(date.getUTCFullYear()).slice(-2);
  const s =
    yy +
    pad(date.getUTCMonth() + 1) +
    pad(date.getUTCDate()) +
    pad(date.getUTCHours()) +
    pad(date.getUTCMinutes()) +
    pad(date.getUTCSeconds()) +
    'Z';
  return derWrap(0x17, Buffer.from(s, 'ascii'));
}

function rdnName(commonName, orgName) {
  return seq(
    set(seq(oid('2.5.4.10'), utf8(orgName))),
    set(seq(oid('2.5.4.3'), utf8(commonName)))
  );
}

function ext(extOid, critical, valueDer) {
  const parts = [oid(extOid)];
  if (critical) parts.push(boolTrue());
  parts.push(octet(valueDer));
  return seq(...parts);
}

function toPem(label, der) {
  const b64 = der.toString('base64');
  const lines = b64.match(/.{1,64}/g) ?? [];
  return `-----BEGIN ${label}-----\n${lines.join('\n')}\n-----END ${label}-----\n`;
}

function signX509({
  subjectCn,
  issuerCn,
  org,
  publicKeySpkiDer,
  issuerPrivateKey,
  isCa,
  sanEntries,
  daysValid,
}) {
  const now = new Date(Date.now() - 60_000);
  const exp = new Date(now.getTime() + daysValid * 86_400_000);
  const serial = randomBytes(16);
  serial[0] &= 0x7f;

  // ecdsa-with-SHA256 (1.2.840.10045.4.3.2)
  const sigAlg = seq(oid('1.2.840.10045.4.3.2'));

  const extensions = [
    // BasicConstraints (2.5.29.19)
    ext('2.5.29.19', true, isCa ? seq(boolTrue()) : seq()),
  ];

  if (isCa) {
    // KeyUsage: keyCertSign (bit 5) + cRLSign (bit 6) => 0x06 with 1 unused bit? Wait:
    // Bit 5 is 0x04, Bit 6 is 0x02 => 0x06, unusedBits=1 (bit 7 unused) -> easier: 0x86 with unused=1
    extensions.push(ext('2.5.29.15', true, derWrap(0x03, Buffer.from([0x01, 0x06]))));
  } else {
    // KeyUsage: digitalSignature (bit 0 = 0x80) | keyEncipherment (bit 2 = 0x20) => 0xa0, unused=5
    extensions.push(ext('2.5.29.15', true, derWrap(0x03, Buffer.from([0x05, 0xa0]))));
    // ExtKeyUsage: id-kp-serverAuth (1.3.6.1.5.5.7.3.1)
    extensions.push(ext('2.5.29.37', false, seq(oid('1.3.6.1.5.5.7.3.1'))));
    if (sanEntries && sanEntries.length > 0) {
      const sanParts = sanEntries.map((entry) => {
        if (entry.type === 'dns') {
          return derWrap(0x82, Buffer.from(entry.value, 'ascii'));
        }
        return derWrap(0x87, Buffer.from(entry.value));
      });
      extensions.push(ext('2.5.29.17', false, seq(...sanParts)));
    }
  }

  const tbs = seq(
    explicit(0, intNum(2)), // v3
    intBuf(serial),
    sigAlg,
    rdnName(issuerCn, org),
    seq(utcTime(now), utcTime(exp)),
    rdnName(subjectCn, org),
    publicKeySpkiDer,
    explicit(3, seq(...extensions))
  );

  const signer = createSign('SHA256');
  signer.update(tbs);
  const sig = signer.sign(issuerPrivateKey);

  return seq(tbs, sigAlg, bitString(sig));
}

export function generateLocalTlsMaterials(targetDir = outDir) {
  fs.mkdirSync(targetDir, { recursive: true });

  const caKeys = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const srvKeys = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });

  const caSpki = caKeys.publicKey.export({ type: 'spki', format: 'der' });
  const srvSpki = srvKeys.publicKey.export({ type: 'spki', format: 'der' });

  const caCertDer = signX509({
    subjectCn: 'LeadBridge Local Dev Root CA',
    issuerCn: 'LeadBridge Local Dev Root CA',
    org: 'LeadBridge Local',
    publicKeySpkiDer: caSpki,
    issuerPrivateKey: caKeys.privateKey,
    isCa: true,
    daysValid: 3650,
  });

  const srvCertDer = signX509({
    subjectCn: '127.0.0.1',
    issuerCn: 'LeadBridge Local Dev Root CA',
    org: 'LeadBridge Local',
    publicKeySpkiDer: srvSpki,
    issuerPrivateKey: caKeys.privateKey,
    isCa: false,
    daysValid: 825,
    sanEntries: [
      { type: 'dns', value: 'localhost' },
      { type: 'ip', value: [127, 0, 0, 1] },
      { type: 'ip', value: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1] },
    ],
  });

  const files = {
    caCert: path.join(targetDir, 'ca.cert.pem'),
    caKey: path.join(targetDir, 'ca.key.pem'),
    serverCert: path.join(targetDir, 'server.cert.pem'),
    serverKey: path.join(targetDir, 'server.key.pem'),
  };

  fs.writeFileSync(files.caCert, toPem('CERTIFICATE', caCertDer));
  fs.writeFileSync(files.caKey, caKeys.privateKey.export({ type: 'pkcs8', format: 'pem' }));
  fs.writeFileSync(files.serverCert, toPem('CERTIFICATE', srvCertDer));
  fs.writeFileSync(files.serverKey, srvKeys.privateKey.export({ type: 'pkcs8', format: 'pem' }));

  const spkiPin = createHash('sha256').update(srvSpki).digest('base64');
  const caCertSha256 = createHash('sha256').update(caCertDer).digest('hex');

  return { files, spkiPin, caCertSha256 };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const result = generateLocalTlsMaterials();
  console.log('Generated free local TLS certificates in:', outDir);
  console.log('  CA Cert:     ', result.files.caCert);
  console.log('  Server Cert: ', result.files.serverCert);
  console.log('  Server Key:  ', result.files.serverKey);
  console.log('  CA SHA-256:  ', result.caCertSha256);
  console.log('  SPKI Pin:    ', result.spkiPin);
  console.log('\nTo run with TLS pinning enabled:');
  console.log('  $env:ENABLE_LOCAL_TLS="1"; $env:LEADBRIDGE_API_ORIGIN="https://127.0.0.1:4000"');
}
