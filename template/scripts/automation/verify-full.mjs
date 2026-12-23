#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { provableHead, recordFullGate } from './lib/full-gate-receipt.mjs';

// Each variable moves checks to other CI jobs, limits a check, or replaces its comparison base.
// The GIT_ variables can make Git report another checkout than the files that the gate reads.
// Add the variables that narrow this project's own gates.
const NARROWING_ENV = [
  'GITHUB_ACTIONS', 'GITHUB_BASE_REF', 'PROJECT_GATES_IN_JOBS', 'VERIFY_FAST_FILES', 'VERIFY_FAST_SKIP_CLOSEOUT', 'VERIFY_LINT_BASE',
  'VERIFY_PATH_POLICY_BASE', 'VERIFY_PLAN_ID', 'PLAN_CLOSEOUT_BASE_REF', 'PLAN_CLOSEOUT_BRANCH_NAME',
  'GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR'
];

function parseArgs(argv) {
  const options = {};
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (!token.startsWith('--')) {
      continue;
    }
    const key = token.slice(2);
    const next = argv[index + 1];
    if (!next || next.startsWith('--')) {
      options[key] = true;
      continue;
    }
    options[key] = next;
    index += 1;
  }
  return options;
}

function asBoolean(value, fallback = false) {
  if (value == null) return fallback;
  if (typeof value === 'boolean') return value;
  const normalized = String(value).trim().toLowerCase();
  if (normalized === 'true' || normalized === '1' || normalized === 'yes') return true;
  if (normalized === 'false' || normalized === '0' || normalized === 'no') return false;
  return fallback;
}

function runCommand(command, dryRun) {
  if (dryRun) {
    console.log(`[verify-full] dry-run: ${command}`);
    return { status: 0 };
  }
  const result = spawnSync(command, {
    shell: true,
    stdio: 'inherit',
    env: process.env
  });
  if (result.error) {
    throw result.error;
  }
  return { status: result.status ?? 1 };
}

async function main() {
  // Only the pre-push hook sets PRE_PUSH_FAST. A leaked value must not drop type-aware lint rules here.
  delete process.env.PRE_PUSH_FAST;
  const options = parseArgs(process.argv.slice(2));
  const dryRun = asBoolean(options['dry-run'], false);
  // CI may skip fast only after its prerequisite Fast Gate succeeds for this run.
  const skipFast = asBoolean(options['skip-fast'], false);
  const commands = [
    ...(skipFast ? [] : ['node ./scripts/automation/verify-fast.mjs']),
    'node ./scripts/check-article-conformance.mjs',
    'node ./scripts/architecture/check-dependencies.mjs',
    'node ./scripts/automation/check-project-gates.mjs --profile full --run'
  ];

  // A partial run proves no commit on its own.
  const narrowed = NARROWING_ENV.filter((name) => process.env[name]);
  const partial = dryRun || skipFast || narrowed.length > 0;
  const head = partial ? '' : provableHead();
  console.log(`[verify-full] running ${commands.length} command(s).`);
  for (const command of commands) {
    const execution = runCommand(command, dryRun);
    if (execution.status !== 0) {
      process.exit(execution.status);
    }
  }

  console.log('[verify-full] passed.');
  if (partial) {
    if (narrowed.length > 0) console.log(`[verify-full] did not record the pass: ${narrowed.join(', ')} can narrow the gate.`);
    return;
  }
  if (head && provableHead() === head) {
    recordFullGate(head);
    console.log(`[verify-full] recorded the pass for ${head}.`);
  } else {
    console.log('[verify-full] did not record the pass: the gate needs one commit without local or untracked changes from start to end.');
  }
}

main().catch((error) => {
  console.error('[verify-full] failed with an unexpected error.');
  console.error(error instanceof Error ? error.stack : String(error));
  process.exit(1);
});
