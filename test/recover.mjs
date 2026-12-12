/**
 * Offline check for crash recovery (L2).
 *
 * A round that never reached its `finally` means the host died mid-install. What
 * the next boot does depends on one question: is the profile manifest still
 * readable?
 *   · readable   → keep what already installed, only say the round was cut short
 *   · unreadable → put that round's own backup back, atomically
 * Both paths are asserted here, plus the "backup is gone" case.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const OLD = {
  'package.json': '{"name":"desktop","dependencies":{"alpha":"1.0.0"},"dsh":{"profile":{"bundles":["alpha"]}}}\n',
  'cordis.patch.yml': '- id: alpha\n  name: alpha\n  config: {}\n',
};
const NEW = {
  'package.json': '{"name":"desktop","dependencies":{"alpha":"1.1.0"},"dsh":{"profile":{"bundles":["alpha"]}}}\n',
  'cordis.patch.yml': '- id: alpha\n  name: alpha\n  config: {version: "1.1.0"}\n',
};
const backupId = '20261207-132519-m5lv';

function seed({ broken }) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'uc-recover-'));
  const profileDir = path.join(home, 'profiles', 'desktop');
  const pluginDir = path.join(home, 'plugin-batch-update');
  const backupDir = path.join(pluginDir, 'backups', backupId);
  fs.mkdirSync(profileDir, { recursive: true });
  fs.mkdirSync(backupDir, { recursive: true });
  for (const name of Object.keys(OLD)) fs.writeFileSync(path.join(backupDir, name), OLD[name]);
  for (const name of Object.keys(NEW)) {
    const text = broken && name === 'package.json' ? NEW[name].slice(0, 40) : NEW[name];
    fs.writeFileSync(path.join(profileDir, name), text);
  }
  fs.writeFileSync(
    path.join(pluginDir, 'state.json'),
    JSON.stringify(
      {
        version: 1,
        savedAt: '2026-12-07T05:26:42.000Z',
        settings: {},
        pending: ['beta'],
        update: {
          status: 'running',
          startedAt: '2026-12-07T05:25:19.780Z',
          finishedAt: null,
          current: 'alpha',
          step: 'installing',
          done: 1,
          total: 2,
          cancel: false,
          interruptReason: null,
          runId: 'r1',
          backupId,
        },
        backups: [
          {
            id: backupId,
            at: '2026-12-07T05:25:19.000Z',
            reason: 'before-update',
            runId: 'r1',
            files: Object.fromEntries(Object.keys(OLD).map((name) => [name, { sha256: 'deadbeef', bytes: OLD[name].length }])),
            bytes: 100,
            pinned: false,
            failed: false,
          },
        ],
      },
      null,
      2,
    ),
  );
  return { home, profileDir, pluginDir };
}

function stubCtx() {
  return {
    pluginManager: null,
    webServer: {
      register() {
        return () => {};
      },
    },
    on() {
      return () => {};
    },
    effect(fn) {
      const dispose = fn();
      return typeof dispose === 'function' ? dispose : () => {};
    },
    get() {
      return undefined;
    },
  };
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
let failures = 0;
const ok = (label, cond, extra) => {
  if (cond) console.log('ok  ' + label);
  else {
    failures += 1;
    console.log('ERR ' + label + (extra ? ' :: ' + JSON.stringify(extra) : ''));
  }
};

async function boot(home, tag) {
  process.env.DSH_HOME = home;
  delete process.env.DSH_PROFILE;
  const { apply } = await import(new URL(`../index.js?recover=${tag}`, import.meta.url).href);
  apply(stubCtx());
  await sleep(30);
}

// ── A. profile is readable: nothing gets rolled back ─────────────────────────
{
  const { home, profileDir, pluginDir } = seed({ broken: false });
  await boot(home, 'kept');
  const read = (name) => fs.readFileSync(path.join(profileDir, name), 'utf8');
  ok('A readable profile keeps the files that already installed', read('package.json') === NEW['package.json'], { got: read('package.json') });
  ok('A cordis.patch.yml untouched', read('cordis.patch.yml') === NEW['cordis.patch.yml']);
  const disk = JSON.parse(fs.readFileSync(path.join(pluginDir, 'state.json'), 'utf8'));
  ok('A round marked interrupted', disk.update?.status === 'interrupted', disk.update);
  ok('A recovery ledger cleared', disk.recovery === null, disk.recovery);
  const outcome = disk.lastAutoRecover?.code;
  ok('A outcome says it kept the state', outcome === 'kept', disk.lastAutoRecover);
  ok('A reason says no rollback happened', /没有回退/.test(disk.update?.interruptReason ?? ''), disk.update?.interruptReason);
  ok('A reason names the plugin that was in flight', /alpha/.test(disk.update?.interruptReason ?? ''), disk.update?.interruptReason);
  ok('A run recorded as seen', Array.isArray(disk.recoveredRuns) && disk.recoveredRuns.includes('r1'), disk.recoveredRuns);
  const leftovers = fs.readdirSync(profileDir).filter((name) => name.includes('.tmp') || name.includes('.batchupdate-'));
  ok('A no temp file left behind', leftovers.length === 0, leftovers);
}

// ── B. profile is unreadable: roll that round back ───────────────────────────
{
  const { home, profileDir, pluginDir } = seed({ broken: true });
  await boot(home, 'broken');
  const read = (name) => fs.readFileSync(path.join(profileDir, name), 'utf8');
  ok('B broken manifest restored to the pre-round content', read('package.json') === OLD['package.json'], { got: read('package.json') });
  ok('B cordis.patch.yml restored too', read('cordis.patch.yml') === OLD['cordis.patch.yml']);
  const disk = JSON.parse(fs.readFileSync(path.join(pluginDir, 'state.json'), 'utf8'));
  ok('B outcome says it rolled back', disk.lastAutoRecover?.code === 'ok', disk.lastAutoRecover);
  ok('B reason explains the damage', /损坏/.test(disk.update?.interruptReason ?? '') && /回滚/.test(disk.update?.interruptReason ?? ''), disk.update?.interruptReason);
  ok('B restore recorded as automatic', disk.lastRestore?.auto === true, disk.lastRestore);
  const leftovers = fs.readdirSync(profileDir).filter((name) => name.includes('.tmp') || name.includes('.batchupdate-'));
  ok('B no temp file left behind', leftovers.length === 0, leftovers);

  // Second boot: the ledger is consumed, files must stay as they are now.
  fs.writeFileSync(path.join(profileDir, 'package.json'), '{"name":"desktop","touched":"after"}\n');
  await boot(home, 'broken2');
  ok('B second boot does not roll back again', JSON.parse(read('package.json')).touched === 'after', { got: read('package.json') });
}

// ── C. the round's backup is gone: explain, never crash ──────────────────────
{
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'uc-recover3-'));
  fs.mkdirSync(path.join(home, 'profiles', 'desktop'), { recursive: true });
  fs.mkdirSync(path.join(home, 'plugin-batch-update'), { recursive: true });
  fs.writeFileSync(path.join(home, 'profiles', 'desktop', 'package.json'), '{"name":"desktop"}\n');
  fs.writeFileSync(
    path.join(home, 'plugin-batch-update', 'state.json'),
    JSON.stringify({ version: 1, update: { status: 'running', runId: 'r2', backupId: 'gone', current: 'x', startedAt: '2026-12-07T00:00:00.000Z' }, backups: [] }),
  );
  await boot(home, 'gone');
  const disk = JSON.parse(fs.readFileSync(path.join(home, 'plugin-batch-update', 'state.json'), 'utf8'));
  ok('C missing backup handled without throwing', disk.lastAutoRecover?.code === 'no-backup', disk.lastAutoRecover);
  ok('C missing backup still explains itself', /备份已经不在了/.test(disk.update?.interruptReason ?? ''), disk.update?.interruptReason);
}

console.log(failures === 0 ? '\nall recovery checks passed' : `\n${failures} recovery check(s) failed`);
process.exitCode = failures === 0 ? 0 : 1;
