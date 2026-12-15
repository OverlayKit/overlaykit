import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { scryptSync, timingSafeEqual } from 'node:crypto';
import { chmod, lstat, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  LOCAL_AUTH_SCHEMA_VERSION,
  SCRYPT_PARAMS,
  ensureServerStopped,
  parseCliArgs,
  resetOwnerPassword,
  validateNewPassword,
} from './reset-owner-password.mjs';

const scriptPath = fileURLToPath(new URL('./reset-owner-password.mjs', import.meta.url));

const inactiveRun = () => {
  const err = new Error('inactive');
  err.status = 3;
  err.stdout = 'inactive\n';
  throw err;
};

function sampleAuthState(overrides = {}) {
  return {
    schemaVersion: LOCAL_AUTH_SCHEMA_VERSION,
    owner: {
      id: 'aa6ec73d-1015-4eef-8ef5-e39fbb59f09a',
      email: 'owner@example.test',
      displayName: 'Local Owner',
      roles: ['owner', 'producer', 'designer'],
      password: {
        algorithm: 'scrypt',
        salt: 'old-salt-base64url',
        cost: 32768,
        blockSize: 8,
        parallelization: 1,
        keyLength: 64,
        hash: 'old-hash-base64url',
      },
      createdAt: '2026-10-24T15:24:12.695Z',
    },
    outputCredential: {
      digest: 'a'.repeat(64),
      showId: '7ac20667-f620-499c-9952-84604be8d693',
      updatedAt: '2026-10-24T19:23:00.000Z',
    },
    ...overrides,
  };
}

async function withFixture(run) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'overlaykit-owner-reset-'));
  await chmod(root, 0o700);
  const serverDir = path.join(root, 'server');
  const backupDir = path.join(root, 'auth-backups');
  await mkdir(serverDir, { mode: 0o700 });
  await chmod(serverDir, 0o700);
  const authFile = path.join(serverDir, 'auth.json');
  try {
    await run({ root, serverDir, backupDir, authFile });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

test('rotates Owner password with exact scrypt params, private backup, and verbatim Output preservation', () =>
  withFixture(async ({ authFile, backupDir }) => {
    const initial = sampleAuthState();
    const initialRaw = JSON.stringify(initial, null, 2);
    await writeFile(authFile, initialRaw, { mode: 0o600 });
    await chmod(authFile, 0o600);

    const newPassword = 'correct-horse-battery-staple-2026';
    const receipt = await resetOwnerPassword({
      authFile,
      backupDir,
      password: newPassword,
      confirmPassword: newPassword,
      run: inactiveRun,
      now: () => new Date('2026-12-15T18:00:00.000Z'),
    });

    assert.equal(receipt.email, initial.owner.email);
    assert.equal(receipt.ownerId, initial.owner.id);
    assert.equal(receipt.outputCredentialPreserved, true);
    assert.equal(receipt.rotatedAt, '2026-12-15T18:00:00.000Z');

    const receiptJson = JSON.stringify(receipt);
    assert.equal(receiptJson.includes(newPassword), false);
    assert.equal(receiptJson.includes(initial.outputCredential.digest), false);
    assert.equal(receiptJson.includes('old-hash'), false);

    // Backup exists, is mode 0600 inside a mode 0700 directory, and matches original bytes.
    assert.equal((await lstat(backupDir)).mode & 0o777, 0o700);
    assert.equal((await lstat(receipt.backupFile)).mode & 0o777, 0o600);
    assert.equal(await readFile(receipt.backupFile, 'utf8'), initialRaw);

    // Updated auth.json stays 0600, preserves owner metadata & outputCredential, updates only password.
    assert.equal((await lstat(authFile)).mode & 0o777, 0o600);
    const updated = JSON.parse(await readFile(authFile, 'utf8'));
    assert.equal(updated.schemaVersion, LOCAL_AUTH_SCHEMA_VERSION);
    assert.deepEqual(updated.outputCredential, initial.outputCredential);
    assert.equal(updated.owner.id, initial.owner.id);
    assert.equal(updated.owner.email, initial.owner.email);
    assert.equal(updated.owner.displayName, initial.owner.displayName);
    assert.deepEqual(updated.owner.roles, initial.owner.roles);
    assert.equal(updated.owner.createdAt, initial.owner.createdAt);

    // Verifier matches AuthService scrypt derivation and rejects the old password.
    const v = updated.owner.password;
    assert.equal(v.algorithm, SCRYPT_PARAMS.algorithm);
    assert.equal(v.cost, SCRYPT_PARAMS.cost);
    assert.equal(v.blockSize, SCRYPT_PARAMS.blockSize);
    assert.equal(v.parallelization, SCRYPT_PARAMS.parallelization);
    assert.equal(v.keyLength, SCRYPT_PARAMS.keyLength);
    assert.notEqual(v.salt, initial.owner.password.salt);
    assert.notEqual(v.hash, initial.owner.password.hash);
    assert.equal(receiptJson.includes(v.salt), false);
    assert.equal(receiptJson.includes(v.hash), false);

    const derived = scryptSync(newPassword, Buffer.from(v.salt, 'base64url'), v.keyLength, {
      N: v.cost,
      r: v.blockSize,
      p: v.parallelization,
      maxmem: SCRYPT_PARAMS.maxMemory,
    });
    assert.equal(timingSafeEqual(derived, Buffer.from(v.hash, 'base64url')), true);
  }));

test('refuses active, activating, reloading, or deactivating server without modifying auth.json', () =>
  withFixture(async ({ authFile, backupDir }) => {
    const initialRaw = JSON.stringify(sampleAuthState(), null, 2);
    await writeFile(authFile, initialRaw, { mode: 0o600 });
    await chmod(authFile, 0o600);

    for (const activeState of ['active', 'activating', 'reloading', 'deactivating']) {
      const run = () => {
        if (activeState === 'active') return 'active\n';
        const err = new Error(activeState);
        err.status = 3;
        err.stdout = `${activeState}\n`;
        throw err;
      };
      assert.throws(() => ensureServerStopped(run), /service-active-refused/);
      await assert.rejects(
        resetOwnerPassword({
          authFile,
          backupDir,
          password: 'valid-long-password-123',
          confirmPassword: 'valid-long-password-123',
          run,
        }),
        /service-active-refused/,
      );
    }
    assert.equal(await readFile(authFile, 'utf8'), initialRaw);
  }));

test('enforces password length and confirmation match without touching auth.json', () =>
  withFixture(async ({ authFile, backupDir }) => {
    const initialRaw = JSON.stringify(sampleAuthState(), null, 2);
    await writeFile(authFile, initialRaw, { mode: 0o600 });
    await chmod(authFile, 0o600);

    assert.throws(() => validateNewPassword('short-11-ch', 'short-11-ch'), /invalid-password/);
    assert.throws(() => validateNewPassword('a'.repeat(257), 'a'.repeat(257)), /invalid-password/);
    assert.throws(
      () => validateNewPassword('valid-password-one', 'valid-password-two'),
      /password-mismatch/,
    );

    await assert.rejects(
      resetOwnerPassword({
        authFile,
        backupDir,
        password: 'too-short',
        confirmPassword: 'too-short',
        run: inactiveRun,
      }),
      /invalid-password/,
    );
    assert.equal(await readFile(authFile, 'utf8'), initialRaw);
  }));

test('refuses unbootstrapped, missing, malformed, symlinked, or non-private auth files', () =>
  withFixture(async ({ root, serverDir, backupDir, authFile }) => {
    await assert.rejects(
      resetOwnerPassword({
        authFile,
        backupDir,
        password: 'valid-password-1234',
        confirmPassword: 'valid-password-1234',
        run: inactiveRun,
      }),
      /auth-file-missing/,
    );

    await writeFile(authFile, JSON.stringify(sampleAuthState({ owner: null })), { mode: 0o600 });
    await chmod(authFile, 0o600);
    await assert.rejects(
      resetOwnerPassword({
        authFile,
        backupDir,
        password: 'valid-password-1234',
        confirmPassword: 'valid-password-1234',
        run: inactiveRun,
      }),
      /owner-not-bootstrapped/,
    );

    await writeFile(authFile, JSON.stringify(sampleAuthState()), { mode: 0o600 });
    await chmod(authFile, 0o644);
    await assert.rejects(
      resetOwnerPassword({
        authFile,
        backupDir,
        password: 'valid-password-1234',
        confirmPassword: 'valid-password-1234',
        run: inactiveRun,
      }),
      /unsafe-private-file/,
    );
    await chmod(authFile, 0o600);

    const link = path.join(serverDir, 'auth-link.json');
    await symlink(authFile, link);
    await assert.rejects(
      resetOwnerPassword({
        authFile: link,
        backupDir,
        password: 'valid-password-1234',
        confirmPassword: 'valid-password-1234',
        run: inactiveRun,
      }),
      /unsafe-private-file/,
    );

    const publicDir = path.join(root, 'public');
    await mkdir(publicDir, { mode: 0o755 });
    await chmod(publicDir, 0o755);
    const publicAuth = path.join(publicDir, 'auth.json');
    await writeFile(publicAuth, JSON.stringify(sampleAuthState()), { mode: 0o600 });
    await chmod(publicAuth, 0o600);
    await assert.rejects(
      resetOwnerPassword({
        authFile: publicAuth,
        backupDir,
        password: 'valid-password-1234',
        confirmPassword: 'valid-password-1234',
        run: inactiveRun,
      }),
      /unsafe-private-directory/,
    );
  }));

test('refuses CLI password flags, positional args, and non-TTY CLI execution', () => {
  assert.deepEqual(parseCliArgs([]), {});
  assert.deepEqual(parseCliArgs(['--auth-file', '/tmp/auth.json']), { authFile: '/tmp/auth.json' });
  assert.throws(() => parseCliArgs(['--password', 'secret-password']), /cli-argument-refused/);
  assert.throws(() => parseCliArgs(['-p', 'secret-password']), /cli-argument-refused/);
  assert.throws(() => parseCliArgs(['secret-password']), /cli-argument-refused/);
  assert.throws(() => parseCliArgs(['--auth-file', 'relative/auth.json']), /absolute-path-required/);

  assert.throws(
    () => execFileSync(process.execPath, [scriptPath, '--password', 'should-be-refused'], { stdio: 'pipe' }),
    (error) => String(error.stderr).includes('cli-argument-refused'),
  );
});
