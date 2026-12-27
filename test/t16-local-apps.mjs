// Local AI apps: start, status, full stop (with leftovers), errors, blockers, and nothing outside the app's folders touched.
// Usage: node test/t16-local-apps.mjs <testDataDir>
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
const DATA = process.argv[2]; fs.rmSync(DATA, { recursive: true, force: true }); fs.mkdirSync(DATA, { recursive: true });
const PORT = 4797, MODEL = 4798, B = `http://127.0.0.1:${PORT}`;
const ok = (c, m) => { console.log((c ? 'PASS ' : 'FAIL ') + m); if (!c) process.exitCode = 1; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// each fake app gets its own copy of node, so its processes really run from its own folder
const ext = process.platform === 'win32' ? '.exe' : '';
const real = fs.realpathSync(DATA), dirs = Object.fromEntries(['model', 'agent', 'model-other'].map((d) => [d, path.join(real, d)]));
for (const d of Object.values(dirs)) { fs.mkdirSync(d); fs.copyFileSync(process.execPath, path.join(d, 'node' + ext)); fs.chmodSync(path.join(d, 'node' + ext), 0o755); }
const exe = (d) => path.join(dirs[d], 'node' + ext);
fs.writeFileSync(path.join(dirs.model, 'serve.mjs'), `import http from 'node:http'; http.createServer((q, r) => r.end('ok')).listen(${MODEL}, '127.0.0.1');`);
fs.writeFileSync(path.join(dirs.model, 'start.mjs'), `import { spawn } from 'node:child_process'; spawn(process.execPath, [${JSON.stringify(path.join(dirs.model, 'serve.mjs'))}], { detached: true, stdio: 'ignore', windowsHide: true }).unref();`);
fs.writeFileSync(path.join(dirs.agent, 'idle.mjs'), 'setInterval(() => {}, 1000);');
const part = (o) => ({ startTimeoutSec: 30, ...o });
fs.writeFileSync(path.join(DATA, 'config.json'), JSON.stringify({ port: PORT, canaryDaily: false, modelCheckHours: 0 }));
fs.writeFileSync(path.join(DATA, 'local-apps.json'), JSON.stringify({ apps: [
  { id: 'both', name: 'Both', parts: [
    part({ id: 'model', start: [exe('model'), path.join(dirs.model, 'start.mjs')], ready: `http://127.0.0.1:${MODEL}/`, folders: [dirs.model] }),
    part({ id: 'agent', start: [exe('agent'), path.join(dirs.agent, 'idle.mjs')], stop: [exe('agent'), '-e', 'process.exit(3)'], folders: [dirs.agent] })] },
  { id: 'broken', parts: [part({ id: 'x', start: [process.execPath, '-e', 'process.exit(7)'], ready: 'http://127.0.0.1:9/', folders: [path.join(real, 'none')] })] },
  { id: 'blocked', blockers: [{ process: 'node', why: 'close node first' }], parts: [part({ id: 'x', start: [exe('agent')], folders: [path.join(real, 'none')] })] },
] }));
const broker = spawn(process.execPath, [path.join(import.meta.dirname, '..', 'src', 'broker.mjs')], { env: { ...process.env, WINGMAN_DATA: DATA }, stdio: 'ignore', windowsHide: true });
const bystander = spawn(exe('model-other'), [path.join(dirs.agent, 'idle.mjs')], { stdio: 'ignore', windowsHide: true });
try {
  for (let i = 0; i < 120; i++) { try { if ((await fetch(B + '/health')).ok) break; } catch { /* not yet */ } await sleep(250); }
  for (let i = 0; i < 100 && !fs.existsSync(path.join(DATA, 'token')); i++) await new Promise((r) => setTimeout(r, 50)); const token = fs.readFileSync(path.join(DATA, 'token'), 'utf8');
  const call = async (method, p, body, tok = token) => { const r = await fetch(B + p, { method, headers: { 'x-wingman-token': tok, 'content-type': 'application/json' }, body: body && JSON.stringify(body) }); return { code: r.status, ...(await r.json()) }; };
  const get = async (id) => (await call('GET', '/api/local?fresh=1')).apps.find((a) => a.id === id);
  ok((await call('GET', '/api/local', null, 'no')).code === 403 && (await call('POST', '/api/local/both/start', {}, 'no')).code === 403, 'the token is needed to read, start and stop');
  ok((await get('both')).state === 'off', 'starts out off');
  ok((await call('POST', '/api/local/nope/start', {})).code === 404, 'an unknown app is refused');
  const first = call('POST', '/api/local/both/start', { wait: true });
  await sleep(300);
  ok((await call('POST', '/api/local/both/stop', {})).code === 409, 'a second click while it is starting is refused');
  const on = (await first).app;
  ok(on.state === 'on' && on.parts.every((p) => p.state === 'on' && p.ram > 0), 'both parts start, with memory use: ' + JSON.stringify(on.error || on.state));
  await call('POST', '/api/local/both/stop', { part: 'agent', wait: true });
  let s = await get('both');
  ok(s.state === 'partial' && s.parts[0].state === 'on' && s.parts[1].state === 'off', 'one part can be stopped alone');
  await call('POST', '/api/local/both/start', { wait: true });
  const off = (await call('POST', '/api/local/both/stop', { wait: true })).app;
  ok(off.state === 'off' && off.parts.every((p) => p.processes === 0) && !off.error, 'full stop leaves no process, even with no stop command or a failing one: ' + JSON.stringify(off.error || off.state));
  ok(bystander.exitCode === null && bystander.signalCode === null, 'a program in a folder with a similar name is left alone');
  const bad = (await call('POST', '/api/local/broken/start', { wait: true })).app;
  ok(/exit code 7/.test(bad.error) && !bad.op, 'a failed start is reported: ' + bad.error);
  ok(/close node first/.test((await call('POST', '/api/local/blocked/start', { wait: true })).app.error), 'a blocker stops the start and says why');
} finally { bystander.kill(); broker.kill(); await sleep(500); }
