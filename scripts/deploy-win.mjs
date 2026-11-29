import { execSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const rootDir = process.cwd();
const distDir = path.join(rootDir, 'dist');
const outDir = path.join(rootDir, 'dist-electron');
const iconPath = path.join(rootDir, 'build', 'icon.ico');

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

function main() {
  if (!fs.existsSync(iconPath)) {
    throw new Error(`Missing Windows icon file: ${iconPath}`);
  }

  console.log('1/4 Cleaning old build artifacts...');
  fs.rmSync(distDir, { recursive: true, force: true });
  fs.rmSync(outDir, { recursive: true, force: true });

  console.log('2/4 Running typecheck & unit tests...');
  run('npm run lint');
  run('npx tsx --test src/utils/clinicLogic.test.ts');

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

  const artifacts = fs
    .readdirSync(outDir)
    .filter((f) => f.endsWith('.exe') || f.endsWith('.zip'));

  console.log('\nDeployment artifacts:');
  for (const file of artifacts) {
    const full = path.join(outDir, file);
    const stat = fs.statSync(full);
    const mb = (stat.size / (1024 * 1024)).toFixed(2);
    console.log(`- ${full} (${mb} MB) SHA256=${sha256File(full)}`);
  }
}

main();
