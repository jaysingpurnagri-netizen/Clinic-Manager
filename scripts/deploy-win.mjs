import { execSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import zlib from 'node:zlib';

const rootDir = process.cwd();
const distDir = path.join(rootDir, 'dist');
const outDir = path.join(rootDir, 'dist-electron');
const buildDir = path.join(rootDir, 'build');
const iconPath = path.join(buildDir, 'icon.ico');
const iconPngPath = path.join(buildDir, 'icon.png');

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    c ^= buf[i];
    for (let k = 0; k < 8; k += 1) {
      c = (c >>> 1) ^ (c & 1 ? 0xedb88320 : 0);
    }
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, 'ascii');
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([len, typeBuf, data, crcBuf]);
}

function createClinicPngBuffer(size = 256) {
  const raw = Buffer.alloc(size * (1 + size * 4));
  const radius = size * 0.2;
  const cx = size / 2;
  const cy = size / 2;

  for (let y = 0; y < size; y += 1) {
    const rowStart = y * (1 + size * 4);
    raw[rowStart] = 0;
    for (let x = 0; x < size; x += 1) {
      const px = rowStart + 1 + x * 4;
      // Rounded square background check
      const dx = Math.max(0, Math.abs(x - cx) - (cx - radius));
      const dy = Math.max(0, Math.abs(y - cy) - (cy - radius));
      const inRoundedRect = dx * dx + dy * dy <= radius * radius;

      if (!inRoundedRect) {
        raw[px] = 0;
        raw[px + 1] = 0;
        raw[px + 2] = 0;
        raw[px + 3] = 0;
        continue;
      }

      // White medical cross inside teal background
      const armHalfW = size * 0.095;
      const armHalfL = size * 0.28;
      const inCross =
        (Math.abs(x - cx) <= armHalfW && Math.abs(y - cy) <= armHalfL) ||
        (Math.abs(y - cy) <= armHalfW && Math.abs(x - cx) <= armHalfL);

      if (inCross) {
        raw[px] = 255;
        raw[px + 1] = 255;
        raw[px + 2] = 255;
        raw[px + 3] = 255;
      } else {
        raw[px] = 13;
        raw[px + 1] = 148;
        raw[px + 2] = 136;
        raw[px + 3] = 255;
      }
    }
  }

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  const idat = zlib.deflateSync(raw);

  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', idat),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

function ensureBuildIcons() {
  fs.mkdirSync(buildDir, { recursive: true });
  if (!fs.existsSync(iconPngPath)) {
    const public512 = path.join(rootDir, 'public', 'pwa-512x512.png');
    if (fs.existsSync(public512)) {
      fs.copyFileSync(public512, iconPngPath);
    } else {
      fs.writeFileSync(iconPngPath, createClinicPngBuffer(256));
    }
    console.log(`Generated missing icon: ${iconPngPath}`);
  }
  if (!fs.existsSync(iconPath)) {
    const pngBuf = createClinicPngBuffer(256);
    const icoHeader = Buffer.alloc(22);
    icoHeader.writeUInt16LE(0, 0); // reserved
    icoHeader.writeUInt16LE(1, 2); // ICO type
    icoHeader.writeUInt16LE(1, 4); // 1 image
    icoHeader[6] = 0; // 256px width
    icoHeader[7] = 0; // 256px height
    icoHeader[8] = 0; // palette
    icoHeader[9] = 0; // reserved
    icoHeader.writeUInt16LE(1, 10); // color planes
    icoHeader.writeUInt16LE(32, 12); // bpp
    icoHeader.writeUInt32LE(pngBuf.length, 14);
    icoHeader.writeUInt32LE(22, 18); // offset
    fs.writeFileSync(iconPath, Buffer.concat([icoHeader, pngBuf]));
    console.log(`Generated missing Windows icon: ${iconPath}`);
  }
}

function run(cmd) {
  console.log(`\n> ${cmd}`);
  execSync(cmd, {
    stdio: 'inherit',
    env: {
      ...process.env,
      CSC_IDENTITY_AUTO_DISCOVERY: 'false',
    },
  });
}

function hasCommand(cmd) {
  try {
    execSync(process.platform === 'win32' ? `where ${cmd}` : `command -v ${cmd}`, {
      stdio: 'ignore',
    });
    return true;
  } catch {
    return false;
  }
}

function sha256File(filePath) {
  const hash = crypto.createHash('sha256');
  hash.update(fs.readFileSync(filePath));
  return hash.digest('hex').toUpperCase();
}

function assertNodeVersion() {
  const major = Number(process.versions.node.split('.')[0] || 0);
  if (major < 18) {
    throw new Error(
      `Node.js v18+ is required (detected v${process.versions.node}). Install from https://nodejs.org/`
    );
  }
}

const INSTALL_CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

function generateCopyCode16() {
  const bytes = crypto.randomBytes(16);
  let out = '';
  for (let i = 0; i < 16; i += 1) {
    out += INSTALL_CODE_ALPHABET[bytes[i] % INSTALL_CODE_ALPHABET.length];
  }
  return out;
}

function writeCopyManifest() {
  const args = process.argv.slice(2);
  const flagArg = args.find((a) => a.startsWith('--copy-code='));
  const requested = String(flagArg ? flagArg.slice('--copy-code='.length) : process.env.CLINIC_COPY_CODE || '')
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, '');
  const hasExplicitCode = /^[A-Z0-9]{16}$/.test(requested);
  const buildCopyCode = hasExplicitCode ? requested : generateCopyCode16();
  const manifest = {
    buildCopyCode,
    developerCopyCode: hasExplicitCode ? requested : '',
    builtAt: new Date().toISOString(),
  };
  fs.mkdirSync(buildDir, { recursive: true });
  fs.writeFileSync(path.join(buildDir, 'copy-manifest.json'), JSON.stringify(manifest, null, 2));
  return buildCopyCode;
}

function main() {
  assertNodeVersion();
  ensureBuildIcons();

  if (process.argv.includes('--ensure-icons-only')) {
    return;
  }

  const buildCopyCode = writeCopyManifest();

  console.log('1/4 Cleaning old build artifacts...');
  fs.rmSync(distDir, { recursive: true, force: true });
  fs.rmSync(outDir, { recursive: true, force: true });

  console.log('2/4 Running typecheck & unit tests...');
  run('npm run lint');
  run('npm test');

  console.log('3/4 Building production frontend...');
  run('npm run build');

  const canBuildNsis = process.platform === 'win32' || hasCommand('wine');
  const args = process.argv.slice(2);
  const forcePortable = args.includes('--zip-only');

  if (canBuildNsis && !forcePortable) {
    console.log('4/4 Packaging Windows NSIS installer (.exe)...');
    run('npx electron-builder --win --x64 --publish never');
  } else {
    console.warn(
      '\n[Notice] NSIS (.exe) compilation requires Windows or Wine on Linux/macOS.'
    );
    console.log('4/4 Building portable Windows package (.zip) instead...');
    run('npx electron-builder --win zip --x64 --publish never');
  }

  const artifacts = fs.existsSync(outDir)
    ? fs
        .readdirSync(outDir)
        .filter((f) => f.endsWith('.exe') || f.endsWith('.zip'))
    : [];

  if (!artifacts.length) {
    throw new Error(`No Windows artifacts (.exe or .zip) produced in ${outDir}`);
  }

  console.log(`\nBuild Copy Code (16-char): ${buildCopyCode}`);
  console.log('\nDeployment artifacts:');
  for (const file of artifacts) {
    const full = path.join(outDir, file);
    const stat = fs.statSync(full);
    const mb = (stat.size / (1024 * 1024)).toFixed(2);
    console.log(`- ${full} (${mb} MB) SHA256=${sha256File(full)}`);
  }
}

main();
