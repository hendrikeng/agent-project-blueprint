// verify:full records the commit that it proved. The pre-push hook requires that record for a gated push to dev or main.
// The records are in the common Git directory, so all worktrees share them. They stop mistakes, not a forged file.
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const git = (...args) => execFileSync('git', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
const receiptPath = (sha) => path.join(git('rev-parse', '--path-format=absolute', '--git-common-dir'), 'verify-full', sha);

// The gate reads the working tree, so it proves HEAD only without local changes. Returns '' when it proves no commit.
export function provableHead() {
  try {
    // Explicit options, because the user's Git settings can hide untracked files and submodule changes.
    return git('status', '--porcelain', '--untracked-files=all', '--ignore-submodules=none') ? '' : git('rev-parse', 'HEAD');
  } catch {
    return '';
  }
}

export function recordFullGate(sha) {
  const file = receiptPath(sha);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${new Date().toISOString()}\n`);
}

// Plan evidence can only be written after the gate, so later Markdown in these folders keeps the proof. Tests can read other documents.
export function hasFullGate(sha) {
  return git('rev-list', '--max-count=50', sha).split('\n')
    .filter((proven) => fs.existsSync(receiptPath(proven)))
    .some((proven) => git('diff', '--name-only', '--no-renames', '--ignore-submodules=none', '-z', proven, sha).split('\0').filter(Boolean)
      .every((file) => /^docs\/(?:exec-plans|future|generated)\/.*\.md$/.test(file)));
}
