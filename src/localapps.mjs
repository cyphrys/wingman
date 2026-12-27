// Local AI apps: start and fully stop heavy programs on this machine (a local model server, a desktop agent…).
// What can be started lives only in <data>/local-apps.json, written by the user. The API takes ids, never commands.
import fs from 'node:fs';
import path from 'node:path';
import { spawn, execFile } from 'node:child_process';
import { DATA_DIR } from './config.mjs';
import { IS_WIN, killTree } from './platform.mjs';

const FILE = () => path.join(DATA_DIR, 'local-apps.json');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const ops = new Map();        // app id -> { action, part, text, since }
const errors = new Map();     // app id -> last error text
let onChange = () => {};
export const onLocalChange = (fn) => { onChange = fn; };
export const localBusy = () => ops.size > 0;

/** The apps in local-apps.json. A broken file is an error, not an empty list. */
export function localApps() {
  if (!fs.existsSync(FILE())) return [];
  let j; try { j = JSON.parse(fs.readFileSync(FILE(), 'utf8').replace(/^\uFEFF/, '')); } catch (e) { throw new Error('local-apps.json is not valid JSON: ' + e.message); }
  return (j.apps || []).filter((a) => a.id && Array.isArray(a.parts)).map((a) => ({ blockers: [], ...a, name: a.name || a.id }));
}

const run = (cmd, args, timeout) => new Promise((resolve, reject) => execFile(cmd, args, { windowsHide: true, timeout, maxBuffer: 16e6 }, (e, out) => (e ? reject(e) : resolve(out))));
const PS_LIST = `$ErrorActionPreference='SilentlyContinue';[Console]::OutputEncoding=[Text.Encoding]::UTF8
$g=@{};Get-CimInstance Win32_PerfFormattedData_GPUPerformanceCounters_GPUProcessMemory|%{if($_.Name -match '^pid_(\\d+)_'){$g[$Matches[1]]+=[double]$_.DedicatedUsage}}
$r=@(Get-CimInstance Win32_Process|%{,@([int]$_.ProcessId,[int]$_.ParentProcessId,$_.Name,$_.ExecutablePath,[double]$_.WorkingSetSize,[double]$g["$($_.ProcessId)"])})
ConvertTo-Json -Compress -Depth 3 -InputObject $r`;

/** Every process as { pid, ppid, name, exe, ram, vram } (bytes; vram is Windows only). Throws when it can't be read. */
export async function processes() {
  if (IS_WIN) {
    const out = await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(PS_LIST, 'utf16le').toString('base64')], 25e3);
    return JSON.parse(out).map(([pid, ppid, name, exe, ram, vram]) => ({ pid, ppid, name: name || '', exe: exe || '', ram: ram || 0, vram: vram || 0 }));
  }
  const out = await run('ps', ['-axo', 'pid=,ppid=,rss=,comm='], 10e3);
  // Linux: ps gives only a short name, the program's full path is behind /proc/<pid>/exe (not readable for other users' programs)
  const full = (pid, comm) => { if (process.platform !== 'linux') return comm; try { return fs.readlinkSync(`/proc/${pid}/exe`).replace(/ \(deleted\)$/, ''); } catch { return comm; } };
  return out.split('\n').map((l) => l.match(/^\s*(\d+)\s+(\d+)\s+(\d+)\s+(.+)$/)).filter(Boolean).map((m) => ({ pid: +m[1], ppid: +m[2], ram: +m[3] * 1024, vram: 0, exe: full(m[1], m[4]), name: path.basename(m[4]) }));
}

const norm = (s) => (IS_WIN ? String(s).replace(/\//g, '\\').toLowerCase() : String(s));
/** A process belongs to a part only when its program file is inside one of the part's folders (never by command line). */
export function belongs(part, proc) {
  const exe = norm(proc.exe);
  return !!exe && (part.folders || []).some((f) => { const d = norm(f).replace(/[\\/]+$/, ''); return d.length > 3 && exe.startsWith(d + (IS_WIN ? '\\' : '/')); });
}
async function answers(url) { try { return (await fetch(url, { signal: AbortSignal.timeout(2500) })).ok; } catch { return false; } }

async function partState(part, procs) {
  const mine = procs.filter((p) => belongs(part, p));
  const main = part.main ? mine.some((p) => norm(p.name) === norm(part.main)) : mine.length > 0;
  const ready = part.ready ? await answers(part.ready) : main;
  const state = !mine.length ? 'off' : ready ? 'on' : 'background';
  return { id: part.id, name: part.name || part.id, about: part.about || '', gui: !!part.gui, state, processes: mine.length, ram: mine.reduce((n, p) => n + p.ram, 0), vram: mine.reduce((n, p) => n + p.vram, 0) };
}
function view(app, parts) {
  const on = parts.filter((p) => p.state === 'on').length;
  return { id: app.id, name: app.name, about: app.about || '', parts, op: ops.get(app.id) || null, error: errors.get(app.id) || null,
    state: on === parts.length ? 'on' : parts.every((p) => p.state === 'off') ? 'off' : 'partial' };
}

let cache = { at: 0, p: null };
/** Live state of every app. Shared for 3 s, so several open windows don't each list all processes. */
export function localStatus(fresh) {
  if (!fresh && cache.p && Date.now() - cache.at < 3000) return cache.p;
  const p = (async () => {
    const apps = localApps();
    if (!apps.length) return [];
    const procs = await processes();
    return Promise.all(apps.map(async (a) => view(a, await Promise.all(a.parts.map((x) => partState(x, procs))))));
  })();
  cache = { at: Date.now(), p };
  p.catch(() => { cache = { at: 0, p: null }; });
  return p;
}

/** Start a program from local-apps.json. Output goes to a log file: a background child may keep the handle open. */
function launch(argv, logName, { gui = false } = {}) {
  const [cmd, ...args] = argv;
  if (!fs.existsSync(cmd)) throw new Error('not found: ' + cmd);
  const fd = gui ? null : fs.openSync(path.join(DATA_DIR, 'logs', `local-${logName}.log`), 'w');
  const stdio = gui ? 'ignore' : ['ignore', fd, fd];
  const script = IS_WIN && /\.(cmd|bat)$/i.test(cmd);
  const opts = { cwd: path.dirname(cmd), stdio, detached: gui || !IS_WIN, windowsHide: !gui };
  const child = script
    ? spawn('cmd.exe', ['/d', '/s', '/c', `"${[cmd, ...args].map((x) => `"${x}"`).join(' ')}"`], { ...opts, windowsVerbatimArguments: true })
    : spawn(cmd, args, opts);
  if (fd != null) fs.closeSync(fd);
  child.unref();
  const exit = new Promise((r) => { child.on('error', (e) => r({ code: -1, error: e.message })); child.on('exit', (code) => r({ code })); });
  return { child, exit };
}

const setOp = (app, op) => { if (op) ops.set(app.id, { since: ops.get(app.id)?.since || Date.now(), ...op }); else ops.delete(app.id); cache = { at: 0, p: null }; onChange(); };

async function startPart(app, part) {
  const now = await partState(part, await processes());
  if (now.state === 'on') return;
  setOp(app, { action: 'start', part: part.id, text: `Starting ${part.name || part.id}…` });
  const { exit } = launch(part.start, `${app.id}-${part.id}`, { gui: !!part.gui });
  let done = null; exit.then((r) => { done = r; });
  const until = Date.now() + (part.startTimeoutSec || 60) * 1000;
  while (Date.now() < until) {
    await sleep(1500);
    if (part.ready ? await answers(part.ready) : (await partState(part, await processes())).state === 'on') return;
    if (done && done.code !== 0) throw new Error(`${part.name || part.id} did not start (${done.error || 'exit code ' + done.code}). Close other heavy apps and try again. Log: logs/local-${app.id}-${part.id}.log`);
  }
  throw new Error(`${part.name || part.id} did not answer in time. Press Stop to clear what is left of it.`);
}

/** Ask nicely first (its own stop command, closing its windows), then end what is left inside its folders. */
async function stopPart(app, part) {
  const mine = async () => (await processes()).filter((p) => belongs(part, p));
  const gone = async (ms) => { const until = Date.now() + ms; let left; do { left = await mine(); if (!left.length) return left; await sleep(800); } while (Date.now() < until); return left; };
  let left = await mine();
  if (!left.length) return;
  setOp(app, { action: 'stop', part: part.id, text: `Stopping ${part.name || part.id}…` });
  if (part.main) {
    for (const p of left.filter((x) => norm(x.name) === norm(part.main))) {
      if (IS_WIN) await run('taskkill', ['/PID', String(p.pid)], 8000).catch(() => {}); else try { process.kill(p.pid, 'SIGTERM'); } catch { /* gone */ }
    }
    await sleep(1500);
  }
  if (part.stop) {
    const { child, exit } = launch(part.stop, `${app.id}-${part.id}-stop`);
    if (!(await Promise.race([exit, sleep((part.stopTimeoutSec || 45) * 1000)]))) killTree(child.pid);
  }
  left = await gone(5000);
  for (let i = 0; left.length && i < 3; i++) { for (const p of left) killTree(p.pid); left = await gone(4000); }
  if (left.length) throw new Error(`${part.name || part.id}: ${left.length} process${left.length === 1 ? '' : 'es'} could not be stopped (${left.map((p) => p.name).join(', ')})`);
}

/** Start or stop an app, or one part of it. Returns at once; progress comes through onLocalChange. */
export function localAction(id, action, partId) {
  const fail = (code, m) => { throw Object.assign(new Error(m), { code }); };
  const app = localApps().find((a) => a.id === id) || fail(404, 'no such local app');
  if (ops.has(id)) fail(409, `${app.name} is already ${ops.get(id).action === 'stop' ? 'stopping' : 'starting'}`);
  const parts = partId ? app.parts.filter((p) => p.id === partId) : app.parts;
  if (!parts.length) fail(404, 'no such part');
  errors.delete(id);
  setOp(app, { action, part: null, text: action === 'stop' ? 'Stopping…' : 'Starting…' });
  const work = (async () => {
    if (action === 'stop') {
      const bad = [];       // one part failing must not leave the others running
      for (const p of [...parts].reverse()) { try { await stopPart(app, p); } catch (e) { bad.push(e.message); } }
      if (bad.length) throw new Error(bad.join(' '));
      return;
    }
    const names = (await processes()).map((p) => norm(p.name));
    for (const b of app.blockers) if ((!b.parts || parts.some((p) => b.parts.includes(p.id))) && names.some((n) => n.startsWith(norm(b.process)))) throw new Error(b.why || `${b.process} is running. Close it first.`);
    for (const p of parts) await startPart(app, p);
  })();
  return work.catch((e) => { errors.set(id, e.message); }).finally(() => setOp(app, null));
}
