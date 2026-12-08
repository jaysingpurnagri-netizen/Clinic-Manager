const { execFileSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

function getLanIpv4Addresses() {
  const addrs = [];
  const nets = os.networkInterfaces();
  for (const name of Object.keys(nets)) {
    for (const net of nets[name] || []) {
      const isV4 = net.family === 'IPv4' || net.family === 4;
      if (isV4 && !net.internal && net.address) {
        addrs.push(net.address);
      }
    }
  }
  return Array.from(new Set(addrs)).sort();
}

function hasOpenSsl() {
  try {
    execFileSync('openssl', ['version'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

function writeSanConfig(filePath, ips) {
  const sanEntries = ['DNS:localhost', 'IP:127.0.0.1'];
  for (const ip of ips) {
    if (/^\d+\.\d+\.\d+\.\d+$/.test(ip) && ip !== '127.0.0.1') {
      sanEntries.push(`IP:${ip}`);
    }
  }
  const conf = [
    '[req]',
    'default_bits = 2048',
    'prompt = no',
    'default_md = sha256',
    'req_extensions = req_ext',
    'distinguished_name = dn',
    '',
    '[dn]',
    'CN = Clinic Manager Local Server',
    'O = Clinic Manager LAN',
    '',
    '[req_ext]',
    'basicConstraints = CA:FALSE',
    'keyUsage = digitalSignature, keyEncipherment',
    'extendedKeyUsage = serverAuth',
    `subjectAltName = ${sanEntries.join(',')}`,
    '',
  ].join('\n');
  fs.writeFileSync(filePath, conf, 'utf8');
}

function ensureLocalTlsCertificates(dataDir) {
  const certDir = path.join(dataDir, 'certs');
  const caKeyPath = path.join(certDir, 'clinic-ca.key');
  const caCertPath = path.join(certDir, 'clinic-ca.crt');
  const serverKeyPath = path.join(certDir, 'server.key');
  const serverCsrPath = path.join(certDir, 'server.csr');
  const serverCertPath = path.join(certDir, 'server.crt');
  const extPath = path.join(certDir, 'san.cnf');
  const metaPath = path.join(certDir, 'san-meta.json');

  const envCert = String(process.env.CLINIC_TLS_CERT || '').trim();
  const envKey = String(process.env.CLINIC_TLS_KEY || '').trim();
  if (envCert && envKey && fs.existsSync(envCert) && fs.existsSync(envKey)) {
    return {
      ok: true,
      source: 'env',
      key: fs.readFileSync(envKey),
      cert: fs.readFileSync(envCert),
      caCert: null,
      caCertPath: null,
      ips: getLanIpv4Addresses(),
    };
  }

  if (!hasOpenSsl()) {
    return { ok: false, reason: 'OPENSSL_NOT_AVAILABLE', ips: getLanIpv4Addresses() };
  }

  fs.mkdirSync(certDir, { recursive: true });
  const ips = getLanIpv4Addresses();

  if (!fs.existsSync(caKeyPath) || !fs.existsSync(caCertPath)) {
    execFileSync(
      'openssl',
      [
        'req',
        '-x509',
        '-new',
        '-nodes',
        '-newkey',
        'rsa:2048',
        '-sha256',
        '-days',
        '3650',
        '-keyout',
        caKeyPath,
        '-out',
        caCertPath,
        '-subj',
        '/CN=Clinic Manager Local Root CA/O=Clinic Manager',
      ],
      { stdio: 'ignore' }
    );
  }

  let prevMeta = null;
  try {
    if (fs.existsSync(metaPath)) {
      prevMeta = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
    }
  } catch {
    prevMeta = null;
  }

  const ipsChanged =
    !prevMeta ||
    !Array.isArray(prevMeta.ips) ||
    prevMeta.ips.join(',') !== ips.join(',') ||
    Date.now() - Number(prevMeta.issuedAt || 0) > 300 * 24 * 60 * 60 * 1000;

  if (!fs.existsSync(serverKeyPath) || !fs.existsSync(serverCertPath) || ipsChanged) {
    writeSanConfig(extPath, ips);
    if (!fs.existsSync(serverKeyPath)) {
      execFileSync('openssl', ['genrsa', '-out', serverKeyPath, '2048'], { stdio: 'ignore' });
    }
    execFileSync(
      'openssl',
      ['req', '-new', '-key', serverKeyPath, '-out', serverCsrPath, '-config', extPath],
      { stdio: 'ignore' }
    );
    execFileSync(
      'openssl',
      [
        'x509',
        '-req',
        '-in',
        serverCsrPath,
        '-CA',
        caCertPath,
        '-CAkey',
        caKeyPath,
        '-CAcreateserial',
        '-out',
        serverCertPath,
        '-days',
        '825',
        '-sha256',
        '-extensions',
        'req_ext',
        '-extfile',
        extPath,
      ],
      { stdio: 'ignore' }
    );
    fs.writeFileSync(metaPath, JSON.stringify({ ips, issuedAt: Date.now() }, null, 2), 'utf8');
  }

  return {
    ok: true,
    source: 'local_ca',
    key: fs.readFileSync(serverKeyPath),
    cert: fs.readFileSync(serverCertPath),
    caCert: fs.readFileSync(caCertPath),
    caCertPath,
    ips,
  };
}

module.exports = {
  ensureLocalTlsCertificates,
  getLanIpv4Addresses,
};
