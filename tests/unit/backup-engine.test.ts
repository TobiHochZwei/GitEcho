import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { runBackup } from '../../src/lib/backup/engine.ts';
import {
  getBackupRuns,
  getRepository,
  initDatabase,
  setRepositoryForcePushRecovery,
  upsertRepository,
} from '../../src/lib/database.ts';
import { getPluginRegistry, type ProviderPlugin } from '../../src/lib/plugins/interface.ts';

function fakePlugin(overrides: Partial<ProviderPlugin>): ProviderPlugin {
  return {
    name: 'github',
    displayName: 'GitHub',
    isConfigured: () => true,
    authenticate: async () => true,
    listRepositories: async () => [],
    cloneRepository: async () => {},
    pullRepository: async () => {},
    getAuthenticatedUrl: (url) => url,
    ...overrides,
  };
}

function git(args: string[], cwd?: string): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
}

function createLocalRemote(dir: string): string {
  const remoteDir = path.join(dir, 'remote.git');
  const seedDir = path.join(dir, 'seed');
  mkdirSync(seedDir, { recursive: true });
  git(['init', '--bare', remoteDir]);
  git(['init', '-b', 'main'], seedDir);
  git(['config', 'user.name', 'GitEcho Test'], seedDir);
  git(['config', 'user.email', 'test@example.invalid'], seedDir);
  writeFileSync(path.join(seedDir, 'README.txt'), 'backup test\n');
  git(['add', 'README.txt'], seedDir);
  git(['commit', '-m', 'Initial commit'], seedDir);
  git(['remote', 'add', 'origin', remoteDir], seedDir);
  git(['push', '-u', 'origin', 'main'], seedDir);
  git(['--git-dir', remoteDir, 'symbolic-ref', 'HEAD', 'refs/heads/main']);
  return remoteDir;
}

describe('runBackup provider failures', () => {
  let dir: string;
  let db: ReturnType<typeof initDatabase>;
  const saved = {
    DATA_DIR: process.env.DATA_DIR,
    CONFIG_DIR: process.env.CONFIG_DIR,
    BACKUPS_DIR: process.env.BACKUPS_DIR,
    BACKUP_MODE: process.env.BACKUP_MODE,
  };

  beforeEach(() => {
    dir = mkdtempSync(path.join(os.tmpdir(), 'gitecho-engine-test-'));
    process.env.DATA_DIR = dir;
    process.env.CONFIG_DIR = dir;
    process.env.BACKUPS_DIR = path.join(dir, 'backups');
    process.env.BACKUP_MODE = 'option1';
    db = initDatabase(dir);
  });

  afterEach(() => {
    db.close();
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(dir, { recursive: true, force: true });
  });

  it('marks the run partial_failure when authentication fails', async () => {
    getPluginRegistry().register(fakePlugin({ authenticate: async () => false }));

    const result = await runBackup();

    assert.equal(result.totalRepos, 0);
    assert.equal(result.failedCount, 1);
    assert.match(result.failures[0].error, /Authentication failed/);
    assert.equal(getBackupRuns(1)[0].status, 'partial_failure');
  });

  it('marks the run partial_failure when listing repositories throws', async () => {
    getPluginRegistry().register(
      fakePlugin({
        listRepositories: async () => {
          throw new Error('boom');
        },
      }),
    );

    const result = await runBackup();

    assert.equal(result.failedCount, 1);
    assert.match(result.failures[0].error, /boom/);
    assert.equal(getBackupRuns(1)[0].status, 'partial_failure');
  });

  it('force-aligns a marked Option 1 repository and clears the marker after success', async () => {
    const repo = {
      url: 'https://github.com/owner/repo.git',
      provider: 'github',
      owner: 'owner',
      name: 'repo',
    };
    const stored = upsertRepository(repo);
    setRepositoryForcePushRecovery(stored.id, true);
    mkdirSync(path.join(process.env.BACKUPS_DIR!, 'github', 'owner', 'repo', '.git'), {
      recursive: true,
    });

    let receivedRecoveryFlag = false;
    getPluginRegistry().register(
      fakePlugin({
        listRepositories: async () => [repo],
        pullRepository: async (_repoDir, opts) => {
          receivedRecoveryFlag = opts?.forcePushRecovery === true;
        },
      }),
    );

    const result = await runBackup();

    assert.equal(result.successCount, 1);
    assert.equal(receivedRecoveryFlag, true);
    assert.equal(getRepository(stored.id)?.force_push_recovery, 0);
  });

  it('keeps the Option 1 recovery marker when the marked backup fails', async () => {
    const repo = {
      url: 'https://github.com/owner/repo.git',
      provider: 'github',
      owner: 'owner',
      name: 'repo',
    };
    const stored = upsertRepository(repo);
    setRepositoryForcePushRecovery(stored.id, true);
    mkdirSync(path.join(process.env.BACKUPS_DIR!, 'github', 'owner', 'repo', '.git'), {
      recursive: true,
    });

    getPluginRegistry().register(
      fakePlugin({
        listRepositories: async () => [repo],
        pullRepository: async () => {
          throw new Error('force-push recovery failed');
        },
      }),
    );

    const result = await runBackup();

    assert.equal(result.failedCount, 1);
    assert.equal(getRepository(stored.id)?.force_push_recovery, 1);
  });

  it('clears the marker after Option 2 completes its normal snapshot flow', async () => {
    process.env.BACKUP_MODE = 'option2';
    const repo = {
      url: 'https://github.com/owner/repo.git',
      provider: 'github',
      owner: 'owner',
      name: 'repo',
    };
    const stored = upsertRepository(repo);
    setRepositoryForcePushRecovery(stored.id, true);

    getPluginRegistry().register(
      fakePlugin({
        listRepositories: async () => [repo],
        cloneRepository: async (_url, targetDir) => {
          mkdirSync(targetDir, { recursive: true });
          writeFileSync(path.join(targetDir, 'README.txt'), 'snapshot\n');
        },
      }),
    );

    const result = await runBackup();

    assert.equal(result.successCount, 1);
    assert.equal(getRepository(stored.id)?.force_push_recovery, 0);
  });

  it('clears the marker after Option 3 completes its normal mirror flow', async () => {
    process.env.BACKUP_MODE = 'option3';
    const remoteDir = createLocalRemote(dir);
    const repo = {
      url: 'https://github.com/owner/repo.git',
      provider: 'github',
      owner: 'owner',
      name: 'repo',
    };
    const stored = upsertRepository(repo);
    setRepositoryForcePushRecovery(stored.id, true);

    getPluginRegistry().register(
      fakePlugin({
        listRepositories: async () => [repo],
        getAuthenticatedUrl: () => remoteDir,
      }),
    );

    const result = await runBackup();

    assert.equal(result.successCount, 1);
    assert.equal(getRepository(stored.id)?.force_push_recovery, 0);
  });
});
