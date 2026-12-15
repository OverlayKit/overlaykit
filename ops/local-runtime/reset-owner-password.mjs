import { execFileSync } from 'node:child_process';
import { randomBytes, randomUUID, scrypt } from 'node:crypto';
import { chmod, lstat, mkdir, open, readFile, realpath, rename, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { pathToFileURL } from 'node:url';
import { sha256 } from './runtime.mjs';

export const SERVICE_NAME = 'overlaykit-local-server';
export const LOCAL_AUTH_SCHEMA_VERSION = 'overlaykit-local-auth/v2';

// Must stay identical to server/src/auth/AuthService.ts.
export const SCRYPT_PARAMS = Object.freeze({
  algorithm: 'scrypt',
  cost: 32768,
  blockSize: 8,
  parallelization: 1,
  keyLength: 64,
  maxMemory: 64 * 1024 * 1024,
});

const ACTIVE_SERVICE_STATES = new Set(['active', 'activating', 'reloading', 'deactivating']);

const defaultRun = (command, args) =>
  execFileSync(command, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });

async function exists(targetPath) {
  try {
    await lstat(targetPath);
    return true;
  } catch (error) {
    if (error.code === 'ENOENT') return false;
    throw error;
  }
}

async function assertPrivateDirectory(directory) {
  if (!path.isAbsolute(directory)) throw new Error('absolute-path-required');
  const s = await lstat(directory);
  if (!s.isDirectory() || s.isSymbolicLink() || s.uid !== process.getuid() || (s.mode & 0o077) !== 0) {
    throw new Error('unsafe-private-directory');
  }
  if ((await realpath(directory)) !== directory) {
    throw new Error('unsafe-private-directory');
  }
}

async function assertPrivateFile(filePath) {
  if (!path.isAbsolute(filePath)) throw new Error('absolute-path-required');
  const s = await lstat(filePath);
  if (!s.isFile() || s.isSymbolicLink() || s.uid !== process.getuid() || (s.mode & 0o077) !== 0) {
    throw new Error('unsafe-private-file');
  }
}

export function ensureServerStopped(run = defaultRun) {
  let state = '';
  try {
    state = String(run('systemctl', ['--user', 'is-active', SERVICE_NAME]) ?? '').trim();
  } catch (error) {
    if (error?.code === 'ENOENT') throw new Error('service-status-unavailable');
    state = String(error?.stdout ?? '').trim();
    if (!ACTIVE_SERVICE_STATES.has(state)) return;
  }
  if (!state || ACTIVE_SERVICE_STATES.has(state)) {
    throw new Error('service-active-refused');
  }
}

export function validateNewPassword(password, confirmPassword) {
  if (typeof password !== 'string' || password.length < 12 || password.length > 256) {
    throw new Error('invalid-password');
  }
  if (password !== confirmPassword) {
    throw new Error('password-mismatch');
  }
  return password;
}

export function derivePasswordVerifier(password) {
  const salt = randomBytes(24).toString('base64url');
  return new Promise((resolve, reject) => {
    scrypt(
      password,
      Buffer.from(salt, 'base64url'),
      SCRYPT_PARAMS.keyLength,
      {
        N: SCRYPT_PARAMS.cost,
        r: SCRYPT_PARAMS.blockSize,
        p: SCRYPT_PARAMS.parallelization,
        maxmem: SCRYPT_PARAMS.maxMemory,
      },
      (error, derivedKey) => {
        if (error) {
          reject(error);
          return;
        }
        resolve({
          algorithm: SCRYPT_PARAMS.algorithm,
          salt,
          cost: SCRYPT_PARAMS.cost,
          blockSize: SCRYPT_PARAMS.blockSize,
          parallelization: SCRYPT_PARAMS.parallelization,
          keyLength: SCRYPT_PARAMS.keyLength,
          hash: derivedKey.toString('base64url'),
        });
      },
    );
  });
}

function validateAuthState(state) {
  if (!state || typeof state !== 'object' || state.schemaVersion !== LOCAL_AUTH_SCHEMA_VERSION) {
    throw new Error('unsupported-auth-state');
  }
  if (state.owner === null) {
    throw new Error('owner-not-bootstrapped');
  }
  const owner = state.owner;
  if (
    typeof owner !== 'object' ||
    typeof owner.id !== 'string' ||
    owner.id.length === 0 ||
    typeof owner.email !== 'string' ||
    owner.email.length === 0 ||
    typeof owner.displayName !== 'string' ||
    owner.displayName.length === 0 ||
    !Array.isArray(owner.roles) ||
    !owner.roles.includes('owner') ||
    typeof owner.createdAt !== 'string' ||
    owner.createdAt.length === 0 ||
    !owner.password ||
    typeof owner.password !== 'object'
  ) {
    throw new Error('malformed-owner-record');
  }
  const output = state.outputCredential;
  if (
    output !== null &&
    (typeof output !== 'object' ||
      typeof output.digest !== 'string' ||
      output.digest.length === 0 ||
      typeof output.showId !== 'string' ||
      output.showId.length === 0 ||
      typeof output.updatedAt !== 'string' ||
      output.updatedAt.length === 0)
  ) {
    throw new Error('malformed-output-credential');
  }
  return state;
}

async function resolveTargetPaths({ home = os.homedir(), authFile, backupDir }) {
  if (authFile) {
    if (!path.isAbsolute(authFile)) throw new Error('absolute-path-required');
    const resolvedBackupDir = backupDir ?? path.join(path.dirname(authFile), '..', 'auth-backups');
    if (!path.isAbsolute(resolvedBackupDir)) throw new Error('absolute-path-required');
    return { authFile, backupDir: resolvedBackupDir };
  }
  const configDir = path.join(home, '.config/overlaykit-local');
  const installFile = path.join(configDir, 'installation.json');
  await assertPrivateDirectory(configDir);
  await assertPrivateFile(installFile);
  const installation = JSON.parse(await readFile(installFile, 'utf8'));
  if (installation?.schema !== 1 || typeof installation.state !== 'string' || !path.isAbsolute(installation.state)) {
    throw new Error('invalid-installation');
  }
  return {
    authFile: path.join(installation.state, 'server', 'auth.json'),
    backupDir: backupDir ?? path.join(installation.state, 'auth-backups'),
  };
}

async function writePrivateFileSynced(filePath, content) {
  const handle = await open(filePath, 'wx', 0o600);
  try {
    await handle.writeFile(content, 'utf8');
    await handle.sync();
  } finally {
    await handle.close();
  }
  await chmod(filePath, 0o600);
}

// Offline local Owner password rotation. Never stops/starts services; refuses while active.
// Preserves owner identity, roles, createdAt and outputCredential verbatim.
export async function resetOwnerPassword({
  home = os.homedir(),
  authFile,
  backupDir,
  password,
  confirmPassword,
  run = defaultRun,
  now = () => new Date(),
} = {}) {
  ensureServerStopped(run);
  const validatedPassword = validateNewPassword(password, confirmPassword);
  const paths = await resolveTargetPaths({ home, authFile, backupDir });

  await assertPrivateDirectory(path.dirname(paths.authFile));
  if (!(await exists(paths.authFile))) {
    throw new Error('auth-file-missing');
  }
  await assertPrivateFile(paths.authFile);

  const originalRaw = await readFile(paths.authFile, 'utf8');
  let parsed;
  try {
    parsed = JSON.parse(originalRaw);
  } catch {
    throw new Error('malformed-auth-json');
  }
  const current = validateAuthState(parsed);

  if (await exists(paths.backupDir)) {
    await assertPrivateDirectory(paths.backupDir);
  } else {
    await mkdir(paths.backupDir, { recursive: true, mode: 0o700 });
    await chmod(paths.backupDir, 0o700);
    await assertPrivateDirectory(paths.backupDir);
  }

  const rotatedAt = now().toISOString();
  const stamp = rotatedAt.replace(/[:.]/g, '-');
  const backupFile = path.join(paths.backupDir, `auth-${stamp}-${randomUUID()}.json`);
  await writePrivateFileSynced(backupFile, originalRaw);
  if (sha256(await readFile(backupFile, 'utf8')) !== sha256(originalRaw)) {
    throw new Error('backup-verification-failed');
  }

  const verifier = await derivePasswordVerifier(validatedPassword);
  const nextState = {
    schemaVersion: current.schemaVersion,
    owner: {
      ...current.owner,
      roles: [...current.owner.roles],
      password: verifier,
    },
    outputCredential: current.outputCredential ? structuredClone(current.outputCredential) : null,
  };
  const nextRaw = JSON.stringify(nextState, null, 2);

  const temporaryPath = path.join(
    path.dirname(paths.authFile),
    `.auth.json.${randomUUID()}.tmp`,
  );
  try {
    await writePrivateFileSynced(temporaryPath, nextRaw);
    await rename(temporaryPath, paths.authFile);
    await chmod(paths.authFile, 0o600);
  } catch (error) {
    await rm(temporaryPath, { force: true });
    throw error;
  }

  return {
    schema: 1,
    email: nextState.owner.email,
    ownerId: nextState.owner.id,
    authFile: paths.authFile,
    backupFile,
    outputCredentialPreserved: nextState.outputCredential !== null,
    rotatedAt,
  };
}

export function parseCliArgs(argv) {
  const options = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--auth-file' || arg === '--backup-dir') {
      const key = arg === '--auth-file' ? 'authFile' : 'backupDir';
      if (options[key] !== undefined || i + 1 >= argv.length) {
        throw new Error('cli-argument-refused');
      }
      const value = argv[++i];
      if (!path.isAbsolute(value)) throw new Error('absolute-path-required');
      options[key] = value;
      continue;
    }
    // Never accept passwords or unknown flags/positionals via argv.
    throw new Error('cli-argument-refused');
  }
  return options;
}

function readHiddenLine(prompt, input = process.stdin, output = process.stderr) {
  if (!input.isTTY || typeof input.setRawMode !== 'function') {
    throw new Error('interactive-tty-required');
  }
  return new Promise((resolve, reject) => {
    const decoder = new StringDecoder('utf8');
    const chars = [];
    const previousRawMode = Boolean(input.isRaw);

    const cleanup = () => {
      input.off('data', onData);
      input.setRawMode(previousRawMode);
      input.pause();
    };

    const onData = (chunk) => {
      const text = decoder.write(chunk);
      for (const ch of text) {
        if (ch === '\u0003') {
          cleanup();
          output.write('\n');
          reject(new Error('aborted'));
          return;
        }
        if (ch === '\r' || ch === '\n' || ch === '\u0004') {
          cleanup();
          output.write('\n');
          resolve(chars.join(''));
          return;
        }
        if (ch === '\u007f' || ch === '\b') {
          chars.pop();
          continue;
        }
        chars.push(ch);
      }
    };

    output.write(prompt);
    input.setRawMode(true);
    input.resume();
    input.on('data', onData);
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const cliOptions = parseCliArgs(process.argv.slice(2));
    ensureServerStopped();
    if (!process.stdin.isTTY) throw new Error('interactive-tty-required');
    const password = await readHiddenLine('New OverlayKit Owner password (12-256 chars): ');
    const confirmPassword = await readHiddenLine('Confirm new OverlayKit Owner password: ');
    const receipt = await resetOwnerPassword({
      ...cliOptions,
      password,
      confirmPassword,
    });
    process.stdout.write(JSON.stringify(receipt, null, 2) + '\n');
  } catch (error) {
    const reason = error instanceof Error ? error.message : 'rotation-failed';
    const hint =
      reason === 'service-active-refused'
        ? ' (stop overlaykit-local-server.service first: systemctl --user stop overlaykit-local-server)'
        : reason === 'invalid-password'
          ? ' (password must be 12 to 256 characters)'
          : reason === 'password-mismatch'
            ? ' (passwords did not match; auth.json unchanged)'
            : reason === 'cli-argument-refused'
              ? ' (passwords must never be passed on the command line)'
              : '';
    process.stderr.write(`reset-owner-password failed: ${reason}${hint}\n`);
    process.exitCode = 1;
  }
}
