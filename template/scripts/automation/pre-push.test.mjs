import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

import { checks, hookEnv, lintBase, protectedPushError, pushChecks, pushedBranches, wholeProgramOnPush } from './pre-push.mjs';
import { createScriptsRepo } from './test-helpers.mjs';

test('pre-push reads pushed branches from Git and ignores deletions and tags', () => {
  const sha = 'a'.repeat(40);
  const zero = '0'.repeat(40);
  assert.deepEqual(pushedBranches([
    `refs/heads/slice/x ${sha} refs/heads/slice/x ${zero}`,
    `HEAD ${sha} refs/heads/fix/y ${zero}`,
    `(delete) ${zero} refs/heads/old ${sha}`,
    `refs/heads/gone ${zero} refs/heads/gone ${sha}`,
    `refs/tags/v1 ${sha} refs/tags/v1 ${zero}`,
    ''
  ].join('\n')), [
    { branch: 'slice/x', sha, remoteSha: zero, exists: false, deleted: false },
    { branch: 'fix/y', sha, remoteSha: zero, exists: false, deleted: false },
    { branch: 'old', sha: zero, remoteSha: sha, exists: true, deleted: true },
    { branch: 'gone', sha: zero, remoteSha: sha, exists: true, deleted: true }
  ]);
});

// Runs the real verify:full in the fixture. The stubbed checks pass, so it records HEAD when the tree is clean.
function recordGate(root, args = [], env = {}) {
  const result = spawnSync('node', ['scripts/automation/verify-full.mjs', ...args], { cwd: root, encoding: 'utf8',
    // CI and the caller can set variables that narrow the gate. Such a run records nothing.
    env: { ...Object.fromEntries(Object.entries(hookEnv(process.env)).filter(([key]) => !/^(?:GITHUB_|VERIFY_|PLAN_CLOSEOUT_|PROJECT_GATES_)/.test(key))), ...env } });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout;
}

async function stubFullGate(root) {
  for (const file of ['automation/verify-fast', 'check-article-conformance', 'architecture/check-dependencies']) {
    await fs.writeFile(path.join(root, `scripts/${file}.mjs`), '');
  }
}

test('pre-push blocks a failed check on the checked-out feature branch and logs each push', async (t) => {
  const root = await createScriptsRepo(t);
  // hookEnv: an inherited GIT_DIR must not point these commands at the real repository.
  const git = (...args) => spawnSync('git', args, { cwd: root, encoding: 'utf8', env: hookEnv(process.env) });
  // Stub checks: lint-changed fails while FAIL_LINT is set. The typecheck gate prints GIT_DIR.
  await fs.writeFile(path.join(root, 'scripts/automation/lint-changed.mjs'), "console.log('LINT', 'HEAVY=' + process.env.AGENT_HEAVY, process.env.LINT_CHANGED_TRACKED_ONLY, process.env.VERIFY_LINT_BASE); process.exitCode = process.env.FAIL_LINT ? 3 : 0;\n");
  await fs.writeFile(path.join(root, 'scripts/automation/check-project-gates.mjs'), "console.log('TYPECHECK', 'HEAVY=' + process.env.AGENT_HEAVY, process.argv.slice(2).join(' '), 'GIT_DIR=' + process.env.GIT_DIR);\n");
  await stubFullGate(root);
  git('init', '-q', '-b', 'dev');
  git('add', 'scripts');
  git('-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-q', '-m', 'base');
  const baseSha = git('rev-parse', 'HEAD').stdout.trim();
  git('update-ref', 'refs/remotes/origin/dev', baseSha);
  git('checkout', '-q', '-b', 'slice/x');
  await fs.mkdir(path.join(root, 'src'));
  await fs.writeFile(path.join(root, 'src/card.ts'), 'export {};\n');
  git('add', 'src/card.ts');
  git('-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-q', '-m', 'card');
  const sha = git('rev-parse', 'HEAD').stdout.trim();
  const logPath = path.join(root, '.git/pre-push.log');

  const hook = (input, extraEnv = {}) => spawnSync('node', ['scripts/automation/pre-push.mjs'], {
    cwd: root, encoding: 'utf8', input, env: { ...hookEnv(process.env), VERIFY_PRE_PUSH: '', FAIL_LINT: '', AGENT_HEAVY: '', ...extraEnv }
  });
  const pushSlice = `refs/heads/slice/x ${sha} refs/heads/slice/x ${'0'.repeat(40)}\n`;

  const passed = hook(pushSlice, { GIT_DIR: path.join(root, '.git') });
  assert.equal(passed.status, 0, passed.stderr);
  // A new branch is checked against the integration branch. Only the typecheck waits for an agent-heavy slot.
  assert.match(passed.stdout, /LINT HEAVY= 1 origin\/dev\nTYPECHECK HEAVY= --gate typecheck --run GIT_DIR=undefined/);
  // An existing remote branch is also checked against the integration branch: an earlier push can have skipped the checks.
  const update = hook(`refs/heads/slice/x ${sha} refs/heads/slice/x ${baseSha}\n`);
  assert.equal(update.status, 0, update.stderr);
  assert.match(update.stdout, /LINT HEAVY= 1 origin\/dev/);
  assert.equal(hook(`refs/heads/slice/x ${sha} refs/heads/slice/x abc\n`).status, 1, 'an unparsable branch line fails closed');
  const failed = hook(pushSlice, { FAIL_LINT: '1' });
  assert.equal(failed.status, 1);
  assert.doesNotMatch(failed.stdout, /TYPECHECK/, 'the first failure stops the checks');
  const skipped = hook(pushSlice, { VERIFY_PRE_PUSH: 'skip', FAIL_LINT: '1' });
  assert.equal(skipped.status, 0);
  assert.match(skipped.stderr, /WARNING: slice\/x was pushed without format, lint, and typecheck checks \(skipped\)/);
  await fs.writeFile(path.join(root, 'src/card.ts'), 'export const dirty = 1;\n');
  assert.equal(hook(pushSlice, { FAIL_LINT: '1' }).status, 0, 'the checks read the working tree, not the pushed commit');
  git('checkout', '-q', '--', 'src/card.ts');
  git('checkout', '-q', 'dev');
  assert.equal(hook(pushSlice, { FAIL_LINT: '1' }).status, 0, 'the checks read the working tree, not the pushed commit');
  const devSha = git('rev-parse', 'HEAD').stdout.trim();
  // The first push creates dev. A push to an existing dev is refused unless the logged escape is set.
  assert.equal(hook(`refs/heads/dev ${devSha} refs/heads/dev ${'0'.repeat(40)}\n`).status, 0);
  // The remote dev is the same commit, so the escape sees a fast-forward.
  const existing = `refs/heads/dev ${devSha} refs/heads/dev ${devSha}\n`;
  const direct = hook(existing);
  assert.equal(direct.status, 1);
  assert.match(direct.stderr, /Direct pushes to dev are not allowed/);
  const unproven = hook(existing, { ALLOW_PROTECTED_PUSH: '1' });
  assert.equal(unproven.status, 1);
  assert.match(unproven.stderr, /no verify:full pass is recorded/);
  recordGate(root);
  assert.equal(hook(existing, { ALLOW_PROTECTED_PUSH: '1' }).status, 0);
  // The gated fallback still runs format, lint, and typecheck: a failing check stops it.
  const gated = hook(existing, { ALLOW_PROTECTED_PUSH: '1', FAIL_LINT: '1' });
  assert.equal(gated.status, 1);
  // The gated push is linted against the remote tip that it fast-forwards.
  assert.match(gated.stdout, new RegExp(`LINT HEAVY= 1 ${devSha}`));
  // Without the checks, the escape is refused.
  assert.equal(hook(existing, { ALLOW_PROTECTED_PUSH: '1', VERIFY_PRE_PUSH: 'skip' }).status, 1);
  const lines = (await fs.readFile(logPath, 'utf8')).trim().split('\n').map((line) => line.split('\t'));
  assert.deepEqual(lines.map((fields) => fields.slice(1, 4)), [
    [sha, 'slice/x', 'pass'],
    [sha, 'slice/x', 'pass'],
    [sha, 'slice/x', 'fail: ./scripts/automation/lint-changed.mjs'],
    [sha, 'slice/x', 'skipped'],
    [sha, 'slice/x', 'skipped: uncommitted changes'],
    [sha, 'slice/x', 'skipped: not checked out'],
    [devSha, 'dev', 'fail: no verify:full pass is recorded for this commit'],
    [devSha, 'dev', 'pass'],
    [devSha, 'dev', 'allowed: ALLOW_PROTECTED_PUSH'],
    [devSha, 'dev', 'fail: ./scripts/automation/lint-changed.mjs'],
    [devSha, 'dev', 'fail: ALLOW_PROTECTED_PUSH needs the checks (skipped)']
  ], 'only the gated escape checks and logs a dev push');
});

test('pre-push checks do not inherit Git variables of the hook, git -c settings, or a CI mode', () => {
  const env = hookEnv({ PATH: '/bin', GIT_DIR: '.git', GIT_CONFIG_PARAMETERS: "'core.hooksPath'='x'", GIT_CONFIG_COUNT: '1',
    GIT_CONFIG_KEY_0: 'user.name', GIT_CONFIG_VALUE_0: 't', GIT_AUTHOR_NAME: 'kept', GITHUB_ACTIONS: 'true', GITHUB_BASE_REF: 'main' });
  assert.deepEqual(env, { PATH: '/bin', GIT_AUTHOR_NAME: 'kept' });
});

test('pre-push protects dev and main from direct pushes, deletions, and non-fast-forward escapes', () => {
  const [local, remote, zero] = ['a'.repeat(40), 'b'.repeat(40), '0'.repeat(40)];
  const push = (branch, fields) => ({ branch, sha: local, remoteSha: remote, exists: true, deleted: false, ...fields });
  const forward = () => true;
  const rewrite = () => false;
  assert.equal(protectedPushError(push('slice/x'), false, forward), '');
  assert.equal(protectedPushError(push('main', { remoteSha: zero, exists: false }), false, forward), '', 'the first push creates main');
  assert.match(protectedPushError(push('main'), false, forward), /Direct pushes to main are not allowed/);
  assert.equal(protectedPushError(push('main'), true, forward), '');
  assert.match(protectedPushError(push('main'), true, rewrite), /only a fast-forward/);
  assert.match(protectedPushError(push('dev', { sha: zero, deleted: true }), true, forward), /Deleting dev is not allowed/);
});

test('pre-push takes the lint base from the remote that receives the push', () => {
  const refs = new Set(['upstream/HEAD', 'origin/dev']);
  assert.equal(lintBase('upstream', (ref) => refs.has(ref)), 'upstream/HEAD');
  assert.equal(lintBase('origin', (ref) => refs.has(ref)), 'origin/dev');
  assert.equal(lintBase('empty', (ref) => refs.has(ref)), '', 'no remote history: lint-changed checks every tracked file');
});

test('pre-push fast mode keeps only the changed-file check for a feature branch, never for a gated push', () => {
  assert.deepEqual(pushChecks({ allowed: false, wholeProgram: true }), { fast: false, checks });
  const fast = pushChecks({ allowed: false, wholeProgram: false });
  assert.equal(fast.fast, true);
  assert.deepEqual(fast.checks.map(([, script]) => script), ['./scripts/automation/lint-changed.mjs']);
  assert.deepEqual(pushChecks({ allowed: true, wholeProgram: false }), { fast: false, checks });
});

test('pre-push whole-program checks stay on unless the committed manifest turns them off', () => {
  const manifest = (value) => () => JSON.stringify({ validationPolicy: { prePushWholeProgram: value } });
  assert.equal(wholeProgramOnPush(manifest(false)), false);
  assert.equal(wholeProgramOnPush(manifest(true)), true);
  for (const value of ['false', 0, null, undefined]) assert.equal(wholeProgramOnPush(manifest(value)), true, String(value));
  assert.equal(wholeProgramOnPush(() => '{not json'), true);
  assert.equal(wholeProgramOnPush(() => { throw new Error('missing at HEAD'); }), true);
});

test('pre-push fast mode end to end: the committed setting skips the typecheck, an untracked one does not', async (t) => {
  const root = await createScriptsRepo(t);
  // hookEnv: an inherited GIT_DIR must not point these commands at the real repository.
  const git = (...args) => {
    const result = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null', ...args], { cwd: root, encoding: 'utf8', env: hookEnv(process.env) });
    assert.equal(result.status, 0, `git ${args.join(' ')}: ${result.stderr}`);
    return result;
  };
  await fs.writeFile(path.join(root, 'scripts/automation/lint-changed.mjs'), "console.log('LINT HEAVY=' + process.env.AGENT_HEAVY, 'FAST=' + process.env.PRE_PUSH_FAST);\n");
  await fs.writeFile(path.join(root, 'scripts/automation/check-project-gates.mjs'), "console.log('TYPECHECK');\n");
  git('init', '-q', '-b', 'dev');
  git('commit', '-q', '--allow-empty', '-m', 'base');
  git('update-ref', 'refs/remotes/origin/dev', 'HEAD');
  git('checkout', '-q', '-b', 'slice/x');
  await fs.writeFile(path.join(root, '.gitignore'), 'docs/governance/policy-manifest.json\n');
  git('add', '.gitignore');
  git('commit', '-q', '-m', 'ignore the manifest first');
  await fs.mkdir(path.join(root, 'docs/governance'), { recursive: true });
  const manifest = path.join(root, 'docs/governance/policy-manifest.json');
  await fs.writeFile(manifest, JSON.stringify({ validationPolicy: { prePushWholeProgram: false } }));
  const hook = () => {
    const sha = git('rev-parse', 'HEAD').stdout.trim();
    return spawnSync('node', ['scripts/automation/pre-push.mjs', 'origin'], { cwd: root, encoding: 'utf8',
      input: `refs/heads/slice/x ${sha} refs/heads/slice/x ${'0'.repeat(40)}\n`, env: { ...hookEnv(process.env), VERIFY_PRE_PUSH: '', PRE_PUSH_FAST: '', AGENT_HEAVY: '' } });
  };
  const untracked = hook();
  assert.equal(untracked.status, 0, untracked.stderr);
  assert.match(untracked.stdout, /LINT HEAVY= FAST=undefined\nTYPECHECK/, 'an untracked manifest keeps every check');
  await fs.writeFile(path.join(root, '.gitignore'), '');
  git('add', '.gitignore', 'docs/governance/policy-manifest.json');
  git('commit', '-q', '-m', 'fast mode');
  const fast = hook();
  assert.equal(fast.status, 0, fast.stderr);
  assert.match(fast.stdout, /LINT HEAVY=0 FAST=1/);
  assert.doesNotMatch(fast.stdout, /TYPECHECK/);
  assert.match(fast.stderr, /fast mode checked format and lint only/);
  const log = await fs.readFile(path.join(root, '.git/pre-push.log'), 'utf8');
  assert.deepEqual(log.trim().split('\n').map((line) => line.split('\t')[3]), ['pass', 'pass (fast)']);
});

test('a gated push needs a verify:full pass of the same code: only later plan Markdown keeps the proof', async (t) => {
  const root = await createScriptsRepo(t);
  const git = (...args) => {
    const result = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null', ...args], { cwd: root, encoding: 'utf8', env: hookEnv(process.env) });
    assert.equal(result.status, 0, `git ${args.join(' ')}: ${result.stderr}`);
    return result.stdout.trim();
  };
  await stubFullGate(root);
  for (const file of ['lint-changed', 'check-project-gates']) await fs.writeFile(path.join(root, `scripts/automation/${file}.mjs`), '');
  git('init', '-q', '-b', 'dev');
  git('add', '.');
  git('commit', '-q', '-m', 'base');
  const remote = git('rev-parse', 'HEAD');
  const commit = async (file, text) => {
    await fs.mkdir(path.dirname(path.join(root, file)), { recursive: true });
    await fs.writeFile(path.join(root, file), text);
    git('add', file);
    git('commit', '-q', '-m', file);
  };
  const push = () => spawnSync('node', ['scripts/automation/pre-push.mjs'], { cwd: root, encoding: 'utf8',
    input: `refs/heads/dev ${git('rev-parse', 'HEAD')} refs/heads/dev ${remote}\n`, env: { ...hookEnv(process.env), VERIFY_PRE_PUSH: '', ALLOW_PROTECTED_PUSH: '1' } }).status;

  await commit('src/a.ts', '1');
  assert.doesNotMatch(recordGate(root, ['--skip-fast']), /recorded/);
  for (const name of ['PROJECT_GATES_IN_JOBS', 'VERIFY_FAST_SKIP_CLOSEOUT'])
    assert.match(recordGate(root, [], { [name]: '1' }), new RegExp(`did not record the pass: ${name}`));
  assert.equal(push(), 1, 'a partial gate proves nothing');
  await fs.writeFile(path.join(root, 'scratch.ts'), 'untracked');
  git('config', 'status.showUntrackedFiles', 'no');
  assert.match(recordGate(root), /did not record/);
  await fs.rm(path.join(root, 'scratch.ts'));
  assert.equal(push(), 1, 'a gate over an untracked file proves nothing');
  assert.match(recordGate(root), /recorded the pass/);
  assert.equal(push(), 0);
  await commit('docs/exec-plans/completed/a.md', 'evidence');
  assert.equal(push(), 0, 'plan evidence follows the gate');
  await commit('docs/governance/RULES.md', 'rule');
  assert.equal(push(), 1, 'a change to another document needs a new pass');
  recordGate(root);
  await commit('src/a.ts', '2');
  assert.equal(push(), 1, 'a code change needs a new pass');
});
