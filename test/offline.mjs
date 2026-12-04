/**
 * Offline check for the "no network" path: when every listVersions call fails
 * the round must end as a single readable failure, not hang and not make the
 * user read one identical row per plugin.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'uc-offline-'));
process.env.DSH_HOME = home;
delete process.env.DSH_PROFILE;
fs.mkdirSync(path.join(home, 'profiles', 'desk'), { recursive: true });

const { apply } = await import(new URL('../index.js', import.meta.url).href);

let registered = null;
let mode = 'throw';
const ctx = {
  pluginManager: {
    listBundles: () => [
      { name: 'alpha', installed: true, update: 'registry', version: '1.0.0', meta: { title: 'Alpha' } },
      { name: 'beta', installed: true, update: 'registry', version: '2.0.0', meta: { title: 'Beta' } },
    ],
    async listVersions(name) {
      if (mode === 'throw') throw new TypeError('fetch failed');
      if (mode === 'refused') return { status: 'refused', problem: 'network', reason: 'registry unreachable', attempts: [] };
      return { status: 'listed', installed: '1.0.0', registry: 'r', attempts: [], versions: [{ version: '1.1.0', bundle: true }], omitted: 0 };
    },
  },
  webServer: {
    register(options) {
      registered = options;
      return () => { registered = null; };
    },
  },
  on: () => () => {},
  effect(fn) { fn(); },
  profileContext: { dir: path.join(home, 'profiles', 'desk') },
};

apply(ctx);

const failures = [];
const ok = (label, condition, detail) => {
  if (!condition) failures.push(label + (detail === undefined ? '' : ' :: ' + JSON.stringify(detail)));
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function request(method, url, body) {
  const out = { status: 0, body: null };
  const req = {
    method,
    url,
    headers: { host: 'dsh.local' },
    async *[Symbol.asyncIterator]() {
      if (body === undefined) return;
      yield Buffer.from(JSON.stringify(body));
    },
    on() {},
  };
  const res = {
    writeHead(status) { out.status = status; },
    end(text) { out.body = JSON.parse(text); },
    destroy() {},
  };
  await registered.handler(req, res);
  return out;
}

async function state() {
  return (await request('GET', '/api/batch-update/state')).body.data;
}

// 1. every call throws (the classic "cable unplugged" path)
await request('POST', '/api/batch-update/check', {});
let snap = await state();
for (let i = 0; i < 100 && snap.check.status === 'running'; i += 1) {
  await sleep(30);
  snap = await state();
}
ok('check did not hang', snap.check.status !== 'running', snap.check);
ok('round ends as failed', snap.check.status === 'failed', snap.check);
ok('failure is one sentence, not 19 rows', snap.skipped.length === 2 && String(snap.check.error).includes('连不上插件源'), snap.check.error);
ok('raw fetch error is not leaked', !snap.skipped.some((entry) => String(entry.reason).includes('fetch failed')), snap.skipped);

// 2. the manager refuses politely (status: 'refused', problem: 'network')
mode = 'refused';
await request('POST', '/api/batch-update/check', {});
snap = await state();
for (let i = 0; i < 100 && snap.check.status === 'running'; i += 1) {
  await sleep(30);
  snap = await state();
}
ok('refused rounds stay done', snap.check.status === 'done', snap.check);
ok('refused rows read as people talk', snap.skipped.every((entry) => entry.code === 'network' && String(entry.reason).includes('稍后重试')), snap.skipped);

// 3. network comes back
mode = 'listed';
await request('POST', '/api/batch-update/check', {});
snap = await state();
for (let i = 0; i < 100 && snap.check.status === 'running'; i += 1) {
  await sleep(30);
  snap = await state();
}
ok('recovery lists updates', snap.check.status === 'done' && snap.items.length === 2, { status: snap.check.status, items: snap.items.length });
ok('previous failure message cleared', !snap.check.error, snap.check.error);

if (failures.length > 0) {
  console.error('FAILED ' + failures.length + ' check(s):');
  for (const line of failures) console.error(' - ' + line);
  process.exit(1);
}
console.log('OFFLINE: all checks passed');
process.exit(0);
