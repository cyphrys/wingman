// Storage page service: hidden without a config, token, app-only, one action at a time, progress, errors, engine crash.
// Usage: node test/t17-storage.mjs <testDataDir>
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
const DATA = process.argv[2]; fs.rmSync(DATA, { recursive: true, force: true }); fs.mkdirSync(DATA, { recursive: true });
const PORT = 4781, B = `http://127.0.0.1:${PORT}`;
const ok = (c, m) => { console.log((c ? 'PASS ' : 'FAIL ') + m); if (!c) process.exitCode = 1; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const engine = path.join(DATA, 'engine.mjs'), calls = path.join(DATA, 'calls.txt'), cfg = path.join(DATA, 'storage.json');
fs.writeFileSync(engine, `import fs from 'node:fs'; const verb = process.argv[2]; const b = JSON.parse(fs.readFileSync(0, 'utf8') || '{}');
fs.appendFileSync(${JSON.stringify(calls)}, JSON.stringify([verb, b, process.argv.length]) + '\\n'); const out = (o) => console.log(JSON.stringify(o));
if (verb === 'status') out({ t: 'part', key: 'drives', data: [{ d: 'C', free: 5, total: 10 }] });
if (verb === 'check') { console.log('not json'); out({ t: 'say', text: 'Looking' }); await new Promise((r) => setTimeout(r, 900)); out({ t: 'part', key: 'check', data: { ask: [{ path: 'x' }] } }); }
if (verb === 'clear') { out({ t: 'error', text: 'java is running' }); process.exitCode = 1; }
if (verb === 'move') { console.error('Boom'); process.exit(3); }`);
fs.writeFileSync(path.join(DATA, 'config.json'), JSON.stringify({ port: PORT, canaryDaily: false, modelCheckHours: 0 }));
const broker = spawn(process.execPath, [path.join(import.meta.dirname, '..', 'src', 'broker.mjs')], { env: { ...process.env, WINGMAN_DATA: DATA }, stdio: 'ignore', windowsHide: true });
try {
  for (let i = 0; i < 120; i++) { try { if ((await fetch(B + '/health')).ok) break; } catch { /* not yet */ } await sleep(250); }
  for (let i = 0; i < 100 && !fs.existsSync(path.join(DATA, 'token')); i++) await new Promise((r) => setTimeout(r, 50)); const token = fs.readFileSync(path.join(DATA, 'token'), 'utf8');
  const call = async (method, p, body, extra = {}) => { const r = await fetch(B + p, { method, headers: { 'x-wingman-token': token, 'content-type': 'application/json', ...extra }, body: body && JSON.stringify(body) }); return { code: r.status, ...(await r.json()) }; };
  ok((await call('GET', '/api/storage')).enabled === false && (await call('POST', '/api/storage/check', {})).code === 404, 'without storage.json the page is off and nothing can start');
  fs.writeFileSync(cfg, '{ broken'); ok(/not valid JSON/.test((await call('GET', '/api/storage')).error), 'a broken storage.json is reported');
  fs.writeFileSync(cfg, JSON.stringify({ command: [process.execPath, engine] }));
  ok((await call('GET', '/api/storage', null, { 'x-wingman-token': 'no' })).code === 403 && (await call('POST', '/api/storage/check', {}, { 'x-wingman-token': 'no' })).code === 403, 'the token is needed');
  ok((await call('POST', '/api/storage/apply', { choices: [] }, { 'x-wingman-session': 'chat-1' })).code === 403 && (await call('POST', '/api/storage/apply', { session: 'chat-1' })).code === 403, 'a chat cannot clean: only the app can');
  const s = await call('GET', '/api/storage'); ok(s.drives?.[0].d === 'C' && !s.op, 'opening the page reads the last results');
  ok(fs.readFileSync(calls, 'utf8').trim().split('\n').length === 1, 'and never starts a scan by itself');
  ok((await call('POST', '/api/storage/format', {})).code === 404, 'an unknown action is refused');
  const seen = []; const ctl = new AbortController(); const st = await fetch(B + '/api/stream', { signal: ctl.signal });
  (async () => { try { let buf = ''; for await (const c of st.body) { buf += Buffer.from(c); let i; while ((i = buf.indexOf('\n\n')) >= 0) { const l = buf.slice(0, i); buf = buf.slice(i + 2); if (l.startsWith('data: ')) { const m = JSON.parse(l.slice(6)); if (m.t === 'storage') seen.push(m.data); } } } } catch { /* closed */ } })();
  const run = call('POST', '/api/storage/check', { wait: true }); await sleep(300);
  ok((await call('POST', '/api/storage/clear', { id: 'a' })).code === 409, 'a second action while one runs is refused');
  const r = await run; ok(r.check?.ask.length === 1 && !r.op && !r.error, 'the check brings its results');
  await sleep(300); // the stream is its own connection: give its last message time to arrive
  ok(seen.some((x) => x.op?.text === 'Looking') && seen.at(-1).op === null, 'open windows see the progress and the end: ' + JSON.stringify(seen.map((x) => x.op?.text ?? null))); ctl.abort();
  await call('POST', '/api/storage/apply', { wait: true, choices: [{ path: 'C:\\x y', do: 'delete' }] });
  const last = JSON.parse(fs.readFileSync(calls, 'utf8').trim().split('\n').at(-1)); ok(last[0] === 'apply' && last[1].choices[0].path === 'C:\\x y' && last[2] === 3, 'choices travel on stdin, never on the command line');
  await call('GET', '/api/storage'); ok(JSON.parse(fs.readFileSync(calls, 'utf8').trim().split('\n').at(-1))[0] === 'status', 'opening the page after an action reads free space again');
  ok((await call('POST', '/api/storage/clear', { id: 'gradle', wait: true })).error === 'java is running', 'the engine\'s own message is shown');
  const m = await call('POST', '/api/storage/move', { id: 'x', wait: true }); ok(/Boom/.test(m.error) && !m.op, 'a crash is reported and frees the page');
} finally { broker.kill(); await sleep(400); }
