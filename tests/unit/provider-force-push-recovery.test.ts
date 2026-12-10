import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { AzureDevOpsPlugin } from '../../src/lib/plugins/azuredevops.ts';
import { GitHubPlugin } from '../../src/lib/plugins/github.ts';
import { GitLabPlugin } from '../../src/lib/plugins/gitlab.ts';
import type { ProviderPlugin } from '../../src/lib/plugins/interface.ts';

function git(args: string[], cwd?: string): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
}

function prepareForcePushedClone(root: string): {
  cloneDir: string;
  remoteHead: string;
  oldHead: string;
} {
  const remoteDir = path.join(root, 'remote.git');
  const originalDir = path.join(root, 'original');
  const rewrittenDir = path.join(root, 'rewritten');
  const cloneDir = path.join(root, 'clone');

  git(['init', '--bare', remoteDir]);

  git(['init', '-b', 'main', originalDir]);
  git(['config', 'user.name', 'GitEcho Test'], originalDir);
  git(['config', 'user.email', 'test@example.invalid'], originalDir);
  writeFileSync(path.join(originalDir, 'old.txt'), 'old history\n');
  git(['add', 'old.txt'], originalDir);
  git(['commit', '-m', 'Original history'], originalDir);
  git(['remote', 'add', 'origin', remoteDir], originalDir);
  git(['push', '-u', 'origin', 'main'], originalDir);
  git(['--git-dir', remoteDir, 'symbolic-ref', 'HEAD', 'refs/heads/main']);

  git(['clone', '--branch', 'main', remoteDir, cloneDir]);
  const oldHead = git(['-C', cloneDir, 'rev-parse', 'HEAD']);

  git(['init', '-b', 'main', rewrittenDir]);
  git(['config', 'user.name', 'GitEcho Test'], rewrittenDir);
  git(['config', 'user.email', 'test@example.invalid'], rewrittenDir);
  writeFileSync(path.join(rewrittenDir, 'new.txt'), 'replacement history\n');
  git(['add', 'new.txt'], rewrittenDir);
  git(['commit', '-m', 'Rewritten history'], rewrittenDir);
  git(['remote', 'add', 'origin', remoteDir], rewrittenDir);
  git(['push', '--force', 'origin', 'main'], rewrittenDir);

  const remoteHead = git(['--git-dir', remoteDir, 'rev-parse', 'refs/heads/main']);
  return { cloneDir, remoteHead, oldHead };
}

const providers: Array<{ name: string; create: () => ProviderPlugin }> = [
  { name: 'GitHub', create: () => new GitHubPlugin() },
  { name: 'GitLab', create: () => new GitLabPlugin() },
  { name: 'Azure DevOps', create: () => new AzureDevOpsPlugin() },
];

describe('provider force-push recovery', () => {
  let tempDir: string;

  afterEach(() => {
    if (tempDir) rmSync(tempDir, { recursive: true, force: true });
  });

  for (const provider of providers) {
    it(`${provider.name} aligns the Option 1 checkout to the force-pushed default branch`, async () => {
      tempDir = mkdtempSync(path.join(os.tmpdir(), 'gitecho-force-push-'));
      const { cloneDir, remoteHead, oldHead } = prepareForcePushedClone(tempDir);
      const plugin = provider.create();
      plugin.getAuthenticatedUrl = (url) => (url.endsWith('.git') ? url : `${url}.git`);

      await plugin.pullRepository(cloneDir, { forcePushRecovery: true });

      assert.equal(git(['-C', cloneDir, 'rev-parse', 'HEAD']), remoteHead);
      assert.notEqual(remoteHead, oldHead);
      assert.equal(git(['-C', cloneDir, 'branch', '--show-current']), 'main');
      assert.equal(git(['-C', cloneDir, 'show', 'HEAD:new.txt']), 'replacement history');
      assert.equal(git(['-C', cloneDir, 'ls-tree', '-r', '--name-only', 'HEAD']), 'new.txt');
    });
  }
});
