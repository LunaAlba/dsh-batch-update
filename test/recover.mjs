/**
 * Offline check for crash recovery.
 * Simulates the state file a killed host leaves behind (update.status=running)
 * and asserts the next boot puts the profile files back to that round's backup.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'uc-recover-'));
process.env.DSH_HOME = home;
process.env.DSH_PROFILE = ''; delete process.env.DSH_PROFILE;

const profileDir = path.join(home, 'profiles', 'desktop');
const pluginDir = path.join(home, 'plugin-batch-update');
const backupId = '20261207-132519-m5lv';
const backupDir = path.join(pluginDir, 'backups', backupId);
fs.mkdirSync(profileDir, { recursive: true });
fs.mkdirSync(backupDir, { recursive: true });

const OLD = {
  'package.json': '{"name":"desktop","dsh":{"profile":{"bundles":["dsh-orb"]}}}\n',
  'cordis.patch.yml': '- id: orb\n  name: dsh-orb\n  config: {}\n',
  'cordis.yml': '[]\n',
};
const NEW = {
  'package.json': '{"name":"desktop","dsh":{"profile":{"bundles":["dsh-orb@0.3.2"]}}}\n',
  'cordis.patch.yml': '- id: orb\n  name: dsh-orb\n  config: {version: "0.3.2"}\n',
  'cordis.yml': '[]\n',
};
for (const name of Object.keys(OLD)) {
  fs.writeFileSync(path.join(backupDir, name), OLD[name]);
  fs.writeFileSync(path.join(profileDir, name), NEW[name]);
}

fs.writeFileSync(
  path.join(pluginDir, 'state.json'),
  JSON.stringify(
    {
      version: 1,
      savedAt: '2026-12-07T05:26:42.000Z',
      settings: {},
      update: {
        status: 'running',
        startedAt: '2026-12-07T05:25:19.780Z',
        finishedAt: null,
        current: 'dsh-orb',
        step: 'installing',
        done: 3,
        total: 6,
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

const { apply } = await import(new URL('../index.js?reload=1', import.meta.url).href);

let state = null;
const ctx = {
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
  pluginManager: null,
  get(key) {
    if (key === 'pluginManager') return null;
    return undefined;
  },
};

let failures = 0;
const ok = (label, cond, extra) => {
  if (cond) console.log('ok  ' + label);
  else {
    failures += 1;
    console.log('ERR ' + label + (extra ? ' :: ' + JSON.stringify(extra) : ''));
  }
};

apply(ctx);
const read = (name) => fs.readFileSync(path.join(profileDir, name), 'utf8');

ok('package.json restored to the pre-round content', read('package.json') === OLD['package.json'], { got: read('package.json') });
ok('cordis.patch.yml restored', read('cordis.patch.yml') === OLD['cordis.patch.yml']);
ok('cordis.yml restored', read('cordis.yml') === OLD['cordis.yml']);

const disk = JSON.parse(fs.readFileSync(path.join(pluginDir, 'state.json'), 'utf8'));
ok('round marked interrupted', disk.update?.status === 'interrupted', disk.update);
ok('recovery ledger cleared', disk.recovery === null, disk.recovery);
ok('run recorded as recovered', Array.isArray(disk.recoveredRuns) && disk.recoveredRuns.includes('r1'), disk.recoveredRuns);
ok('interrupt reason names the plugin and the rollback', /dsh-orb/.test(disk.update?.interruptReason ?? '') && /回滚/.test(disk.update?.interruptReason ?? ''), disk.update?.interruptReason);
ok('auto recover outcome persisted', disk.lastAutoRecover?.code === 'ok', disk.lastAutoRecover);

// Second boot: nothing left to recover, files must stay untouched.
fs.writeFileSync(path.join(profileDir, 'package.json'), '{"name":"desktop","touched":"after"}\n');
apply(ctx);
ok('second boot does not roll back again', JSON.parse(read('package.json')).touched === 'after', { got: read('package.json') });

// A crashed round whose backup is gone: keep the notice, do not crash.
const home2 = fs.mkdtempSync(path.join(os.tmpdir(), 'uc-recover2-'));
process.env.DSH_HOME = home2;
fs.mkdirSync(path.join(home2, 'profiles', 'desktop'), { recursive: true });
fs.mkdirSync(path.join(home2, 'plugin-batch-update'), { recursive: true });
fs.writeFileSync(path.join(home2, 'profiles', 'desktop', 'package.json'), '{"name":"desktop"}\n');
fs.writeFileSync(
  path.join(home2, 'plugin-batch-update', 'state.json'),
  JSON.stringify({ version: 1, update: { status: 'running', runId: 'r2', backupId: 'gone', current: 'x', startedAt: '2026-12-07T00:00:00.000Z' }, backups: [] }),
);
const { apply: apply2 } = await import(new URL('../index.js?reload=2', import.meta.url).href);
apply2(ctx);
const disk2 = JSON.parse(fs.readFileSync(path.join(home2, 'plugin-batch-update', 'state.json'), 'utf8'));
ok('missing backup handled without throwing', disk2.lastAutoRecover?.code === 'no-backup', disk2.lastAutoRecover);
ok('missing backup still explains itself', /备份已经不在了/.test(disk2.update?.interruptReason ?? ''), disk2.update?.interruptReason);

console.log(failures === 0 ? '\nall recovery checks passed' : `\n${failures} recovery check(s) failed`);
process.exitCode = failures === 0 ? 0 : 1;
