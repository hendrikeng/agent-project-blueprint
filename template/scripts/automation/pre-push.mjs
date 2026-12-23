#!/usr/bin/env node
// Blocks a feature-branch push, and an ALLOW_PROTECTED_PUSH fast-forward to dev or main, when format, lint, or typecheck
// fails (in fast mode, a feature-branch push runs only format and lint; see below). Target: less than 9 seconds.
// It runs the formatter (bun fmt or oxfmt) and the linters on the changed files (lint-changed.mjs) and the typecheck gate from project-gates.json.
// It never runs AI reviews. The log is local and untracked: <git dir>/pre-push.log, one tab-separated line per push.
// VERIFY_PRE_PUSH=skip skips the checks of a feature-branch push and logs the skip. A gated push to dev or main is refused instead.
// With validationPolicy.prePushWholeProgram false, a feature-branch push runs only lint-changed with PRE_PUSH_FAST=1, so the
// project's ESLint configuration can drop type-aware rules (lint-changed then turns off unused-directive reports), and logs `pass (fast)`. CI runs the typecheck and the type-aware
// rules. A gated fast-forward to dev or main always runs every check.
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { hasFullGate } from './lib/full-gate-receipt.mjs';

const git = (...args) => execFileSync('git', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
const isAncestor = (ancestor, sha) => spawnSync('git', ['merge-base', '--is-ancestor', ancestor, sha]).status === 0;
const refExists = (ref) => spawnSync('git', ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]).status === 0;

// The changed-file base: the integration or default branch of the remote that receives the push.
// Not the remote branch tip: an earlier push can have skipped the checks. Without one, lint-changed checks every tracked file.
export function lintBase(remote, exists = refExists) {
  return [`${remote}/dev`, `${remote}/HEAD`, `${remote}/main`].find((ref) => exists(ref)) ?? '';
}

// The blueprint branch model: changes reach dev and main only through pull requests.
export const protectedBranches = ['dev', 'main'];
export const featureBranch = (branch) => Boolean(branch) && !['HEAD', ...protectedBranches].includes(branch) && !branch.startsWith('release/');

// Git exports these variables to hooks, also for `git -c` settings. Tests that create their own repositories must not see them.
// The GITHUB_ variables of a caller would select the CI behavior of a check.
export const hookEnv = (env) => Object.fromEntries(Object.entries(env).filter(([key]) =>
  !/^GITHUB_(?:ACTIONS|BASE_REF)$|^GIT_(?:DIR|WORK_TREE|INDEX_FILE|COMMON_DIR|OBJECT_DIRECTORY|ALTERNATE_OBJECT_DIRECTORIES|PREFIX|QUARANTINE_PATH|CONFIG_PARAMETERS|CONFIG_COUNT|CONFIG_KEY_\d+|CONFIG_VALUE_\d+)$/.test(key)));

export const checks = [
  ['node', './scripts/automation/lint-changed.mjs'],
  ['node', './scripts/automation/check-project-gates.mjs', '--gate', 'typecheck', '--run']
];

// Optional: validationPolicy.prePushWholeProgram false in docs/governance/policy-manifest.json. Default: true.
// The setting comes from the pushed commit (HEAD), not the working tree: an untracked file cannot turn on fast mode.
// A missing file, invalid JSON, or any value other than false keeps every check.
export function wholeProgramOnPush(read = () => git('show', 'HEAD:docs/governance/policy-manifest.json')) {
  try {
    return JSON.parse(read()).validationPolicy?.prePushWholeProgram !== false;
  } catch {
    return true;
  }
}

// The checks of one push. `fast` drops the whole-program checks and keeps lint-changed.
export function pushChecks({ allowed, wholeProgram }) {
  const fast = !allowed && !wholeProgram;
  return { fast, checks: fast ? checks.filter(([, script]) => script.endsWith('/lint-changed.mjs')) : checks };
}

// Git passes one `<local ref> <local sha> <remote ref> <remote sha>` line per pushed ref on stdin.
// A deletion has an all-zero local SHA. A new remote branch has an all-zero remote SHA.
// A branch line that does not parse throws: the protected-branch checks must not skip it.
export function pushedBranches(stdin) {
  const sha = (value) => /^[0-9a-f]{40,64}$/.test(value ?? '');
  const zero = (value) => /^0+$/.test(value);
  // The remote ref names the branch: the local side can be `HEAD` or a SHA.
  return stdin.split('\n').map((line) => line.trim().split(/\s+/))
    .filter(([, , ref]) => ref?.startsWith('refs/heads/'))
    .map(([, local, ref, remote]) => {
      if (!sha(local) || !sha(remote)) throw new Error(`cannot parse the pushed ref ${ref}`);
      return { branch: ref.slice('refs/heads/'.length), sha: local, remoteSha: remote, exists: !zero(remote), deleted: zero(local) };
    });
}

// Returns an error message, or '' when the push can continue.
export function protectedPushError({ branch, sha, remoteSha, exists, deleted }, allow, isAncestor) {
  if (!protectedBranches.includes(branch) || (!exists && !deleted)) return '';
  if (deleted) return `Deleting ${branch} is not allowed.`;
  if (!allow) return `Direct pushes to ${branch} are not allowed. Open a pull request.`;
  // The escape covers only a fast-forward: it never rewrites the remote history.
  return isAncestor(remoteSha, sha) ? '' : `ALLOW_PROTECTED_PUSH allows only a fast-forward of the fetched ${branch}.`;
}

// Returns true when the push can continue.
// `allowed` marks a fast-forward to dev or main under ALLOW_PROTECTED_PUSH=1: it always runs every check, also in fast mode.
function check(push, head, logPath, remote, allowed = false) {
  const { branch, sha } = push;
  if (!featureBranch(branch) && !allowed) return true;
  const started = Date.now();
  let result;
  if (process.env.VERIFY_PRE_PUSH === 'skip') result = 'skipped';
  // The checks read the working tree, so they prove only the checked-out commit without local changes.
  else if (sha !== head) result = 'skipped: not checked out';
  else if (git('status', '--porcelain', '--untracked-files=no')) result = 'skipped: uncommitted changes';
  else if (allowed && !hasFullGate(sha)) result = 'fail: no verify:full pass is recorded for this commit';
  else {
    const env = { ...hookEnv(process.env), LINT_CHANGED_TRACKED_ONLY: '1' };
    // A gated push to dev or main is checked against the remote tip that it fast-forwards: exactly what the branch receives.
    const base = allowed ? push.remoteSha : lintBase(remote);
    // A caller's VERIFY_LINT_BASE must not narrow the check. Without a base, lint-changed checks every tracked file.
    if (base) env.VERIFY_LINT_BASE = base;
    else delete env.VERIFY_LINT_BASE;
    const selected = pushChecks({ allowed, wholeProgram: wholeProgramOnPush() });
    if (selected.fast) env.PRE_PUSH_FAST = '1';
    else delete env.PRE_PUSH_FAST;
    const failed = selected.checks.find(([command, ...args]) => {
      console.error(`[pre-push] ${command} ${args.join(' ')}`);
      // The fast changed-file check takes seconds, but its wait for an agent-heavy slot took up to 30 minutes.
      // With type-aware rules it can use more than 3 GB, so whole-program and gated pushes keep the slot.
      const checkEnv = base && selected.fast && args[0].endsWith('/lint-changed.mjs') ? { ...env, AGENT_HEAVY: '0' } : env;
      return spawnSync(command, args, { env: checkEnv, stdio: ['ignore', 'inherit', 'inherit'] }).status !== 0;
    });
    // A fast push logs `pass (fast)`: CI, not the hook, runs the typecheck and the type-aware rules.
    result = failed ? `fail: ${failed[1]}` : selected.fast ? 'pass (fast)' : 'pass';
  }
  // The escape exists only for a checked fast-forward. Without the checks, it is refused.
  if (allowed && result.startsWith('skipped')) result = `fail: ALLOW_PROTECTED_PUSH needs the checks (${result})`;
  const seconds = ((Date.now() - started) / 1000).toFixed(1);
  if (result === 'pass (fast)') console.error(`[pre-push] ${branch}: fast mode checked format and lint only. CI runs the typecheck and the type-aware rules.`);
  if (result.startsWith('skipped')) console.error(`[pre-push] WARNING: ${branch} was pushed without format, lint, and typecheck checks (${result}). CI still checks it.`);
  console.error(`[pre-push] ${branch}: ${result} in ${seconds} s`);
  fs.appendFileSync(logPath, `${new Date().toISOString()}\t${sha}\t${branch}\t${result}\t${seconds}\n`);
  return !result.startsWith('fail');
}

function main() {
  const logPath = path.resolve(git('rev-parse', '--git-dir'), 'pre-push.log');
  const head = git('rev-parse', 'HEAD');
  const remote = process.argv[2] || 'origin';
  let pushed;
  try {
    pushed = pushedBranches(fs.readFileSync(0, 'utf8'));
  } catch (error) {
    console.error(`[pre-push] ${error.message}`);
    return false;
  }
  // The first push creates the branch. ALLOW_PROTECTED_PUSH=1 is the logged escape for a gated fast-forward.
  const allow = process.env.ALLOW_PROTECTED_PUSH === '1';
  const error = pushed.map((push) => protectedPushError(push, allow, isAncestor)).find(Boolean);
  if (error) {
    console.error(`[pre-push] ${error}`);
    return false;
  }
  let ok = true;
  const isAllowed = ({ branch, exists }) => allow && exists && protectedBranches.includes(branch);
  for (const branch of pushed.filter(({ deleted }) => !deleted)) ok = check(branch, head, logPath, remote, isAllowed(branch)) && ok;
  if (!ok) {
    console.error('[pre-push] Fix the findings above and push again.');
    return false;
  }
  // Log only after every ref passed, because Git rejects the whole push otherwise.
  for (const push of pushed.filter(({ branch, exists }) => exists && protectedBranches.includes(branch))) {
    fs.appendFileSync(logPath, `${new Date().toISOString()}\t${push.sha}\t${push.branch}\tallowed: ALLOW_PROTECTED_PUSH\t0.0\n`);
  }
  return true;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exit(main() ? 0 : 1);
}
