/**
 * Offline check for the L1 hardening.
 *
 * 1. `updateBundle` is made to leave a half-written `package.json` (exactly what a
 *    power cut during the engine's own write looks like). The plugin must notice
 *    it in the same step, put this round's backup back atomically, and say so.
 * 2. A healthy update must not be touched: no restore, no repair message.
 * 3. Neither path may leave a temp file next to the manifest.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const ORIGINAL = '{\n  "name": "desktop",\n  "dependencies": { "alpha": "1.0.0" },\n  "dsh": { "profile": { "bundles": ["alpha"] } }\n}\n';

function makeHarness(homeName) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), `uc-${homeName}-`));
  const profileDir = path.join(home, 'profiles', 'desktop');
  fs.mkdirSync(profileDir, { recursive: true });
  fs.writeFileSync(path.join(profileDir, 'package.json'), ORIGINAL);
  return { home, profileDir };
}

function fakeRes() {
  const out = { status: 0, body: null };
  const res = {
    writeHead(status) {
      out.status = status;
    },
    end(text) {
      out.body = JSON.parse(text);
    },
    destroy() {},
  };
  return { res, out };
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function start(home, writeManifest, cacheTag) {
  process.env.DSH_HOME = home;
  delete process.env.DSH_PROFILE;
  const { apply } = await import(new URL(`../index.js?l1=${cacheTag}`, import.meta.url).href);

  let installed = '1.0.0';
  let registered = null;
  const manager = {
    listBundles() {
      return [{ name: 'alpha', installed: true, update: 'registry', version: installed, meta: { title: { zh: '阿尔法' } } }];
    },
    async listVersions() {
      return {
        status: 'listed',
        installed,
        registry: 'https://registry.npmjs.org',
        attempts: [],
        versions: [{ version: '1.1.0', bundle: true, tags: ['latest'], publishedAt: '2026-12-01T00:00:00.000Z' }],
        omitted: 0
      };
    },
    async updateBundle() {
      installed = '1.1.0';
      writeManifest();
      return { from: '1.0.0', to: '1.1.0', step: 'install', result: { changed: true, application: 'applied', stage: 'install', target: 'alpha' } };
    },
  };
  const ctx = {
    pluginManager: manager,
    webServer: {
      register(options) {
        registered = options;
        return () => {
          registered = null;
        };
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
  apply(ctx);

  const call = async (method, url, body) => {
    const { res, out } = fakeRes();
    const req = {
      method,
      url,
      headers: { host: '127.0.0.1:58204' },
      on(event, listener) {
        if (event === 'data' && body !== undefined) listener(Buffer.from(JSON.stringify(body)));
        if (event === 'end') listener();
        return this;
      },
      destroy() {},
    };
    await registered.handler(req, res);
    return out.body;
  };

  await call('POST', '/api/batch-update/check');
  for (let i = 0; i < 100; i += 1) {
    const state = (await call('GET', '/api/batch-update/state')).data;
    if (state.check.status !== 'running') break;
    await sleep(20);
  }
  return { call };
}

let failures = 0;
const ok = (label, cond, extra) => {
  if (cond) console.log('ok  ' + label);
  else {
    failures += 1;
    console.log('ERR ' + label + (extra ? ' :: ' + JSON.stringify(extra) : ''));
  }
};

const leftovers = (profileDir) => fs.readdirSync(profileDir).filter((name) => name.includes('.tmp') || name.includes('.batchupdate-'));

// ── 1. the engine leaves a half-written manifest ─────────────────────────────
{
  const { home, profileDir } = makeHarness('l1-broken');
  const { call } = await start(home, () => fs.writeFileSync(path.join(profileDir, 'package.json'), '{"name":"desktop","dependencies":{"alpha":"1.1.0"'), 'broken');
  await call('POST', '/api/batch-update/update', { names: ['alpha'] });
  let state = null;
  for (let i = 0; i < 200; i += 1) {
    state = (await call('GET', '/api/batch-update/state')).data;
    if (state.update.status !== 'running') break;
    await sleep(20);
  }

  const text = fs.readFileSync(path.join(profileDir, 'package.json'), 'utf8');
  let parsed = null;
  try {
    parsed = JSON.parse(text);
  } catch {
    parsed = null;
  }
  ok('manifest is readable again after the repair', parsed !== null, { text });
  ok('manifest content is the pre-round one', text === ORIGINAL, { text });
  const result = state.results.find((entry) => entry.name === 'alpha');
  ok('the broken plugin is reported as failed', result?.status === 'failed', result);
  ok('the message names the damage and the repair', /损坏/.test(result?.message ?? '') && /已自动还原/.test(result?.message ?? ''), result?.message);
  ok('the round says it was interrupted for that reason', /还原/.test(state.update.interruptReason ?? ''), state.update.interruptReason);
  ok('restore was flagged as a profile repair', state.lastRestore?.reason === 'profile-broken', state.lastRestore);
  ok('no temp file left behind', leftovers(profileDir).length === 0, leftovers(profileDir));
}

// ── 2. a healthy update is left alone ────────────────────────────────────────
{
  const { home, profileDir } = makeHarness('l1-healthy');
  const NEW = '{\n  "name": "desktop",\n  "dependencies": { "alpha": "1.1.0" },\n  "dsh": { "profile": { "bundles": ["alpha"] } }\n}\n';
  const { call } = await start(home, () => fs.writeFileSync(path.join(profileDir, 'package.json'), NEW), 'healthy');
  await call('POST', '/api/batch-update/update', { names: ['alpha'] });
  let state = null;
  for (let i = 0; i < 200; i += 1) {
    state = (await call('GET', '/api/batch-update/state')).data;
    if (state.update.status !== 'running') break;
    await sleep(20);
  }
  ok('healthy update stays applied', fs.readFileSync(path.join(profileDir, 'package.json'), 'utf8') === NEW);
  const result = state.results.find((entry) => entry.name === 'alpha');
  ok('healthy update reports ok', result?.status === 'ok', result);
  ok('healthy update was not restored', state.lastRestore?.reason !== 'profile-broken', state.lastRestore);
  ok('no temp file left behind', leftovers(profileDir).length === 0, leftovers(profileDir));
}

console.log(failures === 0 ? '\nall L1 checks passed' : `\n${failures} L1 check(s) failed`);
process.exitCode = failures === 0 ? 0 : 1;
