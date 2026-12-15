import { describe, expect, it } from 'vitest';
import { chmod, mkdir, mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { AuthService } from '../../src/auth/AuthService';
import { FileAuthStore } from '../../src/auth/FileAuthStore';

const resetModuleUrl = new URL(
  '../../../ops/local-runtime/reset-owner-password.mjs',
  import.meta.url,
).href;

describe('offline local Owner password rotation compatibility with AuthService', () => {
  it('replaces Owner password while preserving AuthService login semantics and Output token', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'overlaykit-auth-reset-'));
    await chmod(root, 0o700);
    const serverDir = path.join(root, 'server');
    const backupDir = path.join(root, 'auth-backups');
    await mkdir(serverDir, { mode: 0o700 });
    await chmod(serverDir, 0o700);
    const authFile = path.join(serverDir, 'auth.json');

    try {
      const initialAuth = new AuthService(new FileAuthStore(authFile));
      await initialAuth.init();
      const setup = await initialAuth.setup({
        email: 'owner@example.test',
        displayName: 'Local Owner',
        password: 'initial-owner-password-123',
      });
      const output = await initialAuth.rotateOutputToken(setup.session.user, 'show-testprod');

      const { resetOwnerPassword } = (await import(resetModuleUrl)) as {
        resetOwnerPassword: (opts: Record<string, unknown>) => Promise<{
          email: string;
          ownerId: string;
          outputCredentialPreserved: boolean;
        }>;
      };

      const receipt = await resetOwnerPassword({
        authFile,
        backupDir,
        password: 'rotated-owner-password-456',
        confirmPassword: 'rotated-owner-password-456',
        run: () => {
          const err = new Error('inactive') as Error & { status: number; stdout: string };
          err.status = 3;
          err.stdout = 'inactive\n';
          throw err;
        },
      });

      expect(receipt.email).toBe('owner@example.test');
      expect(receipt.ownerId).toBe(setup.session.user.id);
      expect(receipt.outputCredentialPreserved).toBe(true);

      const reloadedAuth = new AuthService(new FileAuthStore(authFile));
      await reloadedAuth.init();
      expect(reloadedAuth.isSetupRequired()).toBe(false);

      await expect(
        reloadedAuth.login({
          email: 'owner@example.test',
          password: 'initial-owner-password-123',
        }),
      ).rejects.toMatchObject({ code: 'INVALID_CREDENTIALS', status: 401 });

      const login = await reloadedAuth.login({
        email: 'owner@example.test',
        password: 'rotated-owner-password-456',
      });
      expect(login.session.user).toEqual(setup.session.user);
      expect(reloadedAuth.authenticateOutputToken(output.token)).toEqual({
        showId: 'show-testprod',
      });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
