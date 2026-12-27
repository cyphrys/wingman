// Jettison, part 2: scan, clean, hold, restore. What may be listed and what is locked: jettison-catalog.mjs.
//
//   const j = createJettison();  await j.scan();  await j.clean({ scan: id, items: [ids] });  await j.held();  await j.restore(id);
//
// The rules this file keeps:
//  - Nothing runs by itself. A clean needs the id of the newest scan and item ids from that scan, never a path.
//  - Every single thing is checked against the locks again right before it is touched, whatever the scan said.
//  - Things are renamed first and deleted second. Windows refuses to rename what a program holds open, so a cache is never half deleted under a running app.
//  - Files are copied to the holding folder, compared by content, and only then removed. A crash at any point loses nothing: see recover().
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { execFile } from 'node:child_process';
import net from 'node:net';
import { DATA_DIR } from './config.mjs';
import { entries, lockedBy, linkOnTheWay, precious, within } from './jettison-catalog.mjs';

const DAY = 864e5, BUSY = 15 * 6e4, SCAN_GOOD_FOR = DAY, TRASH = /^\.jettison-[0-9a-f]{12}$/, HELD = /^h-[0-9a-z]+-[0-9a-f]{8}$/;
const hex = (n) => randomBytes(n).toString('hex');
const there = (p) => { try { fs.lstatSync(p); return true; } catch (e) { return e.code !== 'ENOENT'; } };
const real = (p) => { try { return fs.realpathSync.native(p); } catch { return path.resolve(p); } };
const read = (f, d) => { try { return JSON.parse(fs.readFileSync(f, 'utf8').replace(/^\uFEFF/, '')); } catch { return d; } };
/** Whole or not at all, also after a power cut. */
const save = (f, o) => { fs.mkdirSync(path.dirname(f), { recursive: true }); const d = fs.openSync(f + '.new', 'w'); try { fs.writeSync(d, JSON.stringify(o)); fs.fsyncSync(d); } finally { fs.closeSync(d); } fs.renameSync(f + '.new', f); };
const quiet = (fn) => { try { fn(); return true; } catch { return false; } };
/** The real spelling of a path (no short 8.3 names), also when its end does not exist yet. */
const spelled = (p) => { p = path.resolve(p); return there(p) || path.dirname(p) === p ? real(p) : path.join(spelled(path.dirname(p)), path.basename(p)); };
export class Refused extends Error {}
const refuse = (m, code = 400) => { throw Object.assign(new Refused(m), { code }); };

// ---------- facts about this PC (tests bring their own) ----------
const cmd = (exe, args) => new Promise((ok) => execFile(exe, args, { windowsHide: true, maxBuffer: 16e6, timeout: 20e3 }, (e, out) => ok(e ? null : out)));
/** Names of running programs in small letters, or null when Windows does not say. */
async function programs() { const o = await cmd('tasklist.exe', ['/fo', 'csv', '/nh']), s = o && new Set([...o.matchAll(/^"([^"]+)"/gm)].map((m) => m[1].toLowerCase())); return s?.size ? s : null; }
async function downloadsFolder(home) {
  const key = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\User Shell Folders', o = await cmd('reg.exe', ['query', key, '/v', '{374DE290-123F-4565-9164-39C4925E467B}']);
  const v = o?.match(/REG_(?:EXPAND_)?SZ\s+(.+?)\s*$/m)?.[1]?.replace(/%([^%]+)%/g, (_, n) => process.env[n] || '');
  return v && path.isAbsolute(v) ? v : path.join(home, 'Downloads');
}
/** Windows' swap and sleep files can't be measured the normal way, only listed. */
async function systemFiles(drive) {
  const o = await cmd('cmd.exe', ['/d', '/c', 'dir', '/a', '/-c', path.join(drive, '*.sys')]), size = (n) => Number(o?.match(new RegExp(`(\\d+)\\s+${n.replace('.', '\\.')}`, 'i'))?.[1] || 0);
  return [['swap', 'pagefile.sys', 'Windows swap file', 'Grows when memory runs short. Only you can change it, in Windows settings.'], ['sleep', 'hiberfil.sys', 'Windows sleep file', 'Used for hibernation and fast start.']].map(([id, f, name, note]) => ({ id, group: 'windows', kind: 'info', name, note, bytes: size(f) })).filter((x) => x.bytes);
}
const isAdmin = (windir) => { try { fs.readdirSync(path.join(windir, 'System32', 'config')); return true; } catch { return false; } };

async function thisPc(data) {
  const home = os.homedir(), local = process.env.LOCALAPPDATA || path.join(home, 'AppData', 'Local'), windir = process.env.SystemRoot || 'C:\\Windows', drive = path.parse(windir).root;
  const conf = read(path.join(data, 'jettison.json'), {}), more = (Array.isArray(conf.downloads) ? conf.downloads : []).filter((d) => typeof d === 'string' && path.isAbsolute(d));
  return { home, local, roaming: process.env.APPDATA || path.join(home, 'AppData', 'Roaming'), temp: path.join(local, 'Temp'), windir, drive, programData: process.env.ProgramData || path.join(drive, 'ProgramData'), downloads: [await downloadsFolder(home), ...more], hold: conf.hold, holdDays: conf.holdDays, programs, systemFiles, admin: isAdmin(windir) };
}

// ---------- measuring ----------
/** Everything about one file or folder, without following links. */
async function measure(p) {
  const m = { bytes: 0, files: 0, newest: 0, touched: 0, links: 0, unreadable: 0, precious: '', sig: 0n };
  const seen = (rel, s) => { m.sig ^= BigInt('0x' + createHash('sha1').update(`${rel}|${s.isFile() ? s.size + '|' + Math.round(s.mtimeMs) : 'd'}`).digest('hex').slice(0, 16)); };      // any edit, new, gone or renamed file shows
  const note = (s, name, inside) => { if (s.isSymbolicLink()) { m.links++; return; } if (inside && !m.precious && precious(name)) m.precious = name; if (s.isFile()) { m.files++; m.bytes += s.size; } if (s.isFile() || !inside) { m.newest = Math.max(m.newest, s.mtimeMs); m.touched = Math.max(m.touched, s.mtimeMs, s.ctimeMs, s.birthtimeMs || 0); } };
  const walk = async (dir) => {
    let names; try { names = await fsp.readdir(dir); } catch { m.unreadable++; return; }
    for (let i = 0; i < names.length; i += 64) {
      const subs = await Promise.all(names.slice(i, i + 64).map(async (n) => { const q = path.join(dir, n); try { const s = await fsp.lstat(q); note(s, n, true); seen(path.relative(p, q), s); return s.isDirectory() ? q : null; } catch (e) { if (e.code !== 'ENOENT') m.unreadable++; return null; } }));
      for (const q of subs) if (q) await walk(q);
    }
  };
  let s; try { s = await fsp.lstat(p); } catch (e) { return e.code === 'ENOENT' ? null : { ...m, unreadable: 1 }; }
  note(s, path.basename(p), false); seen('', s); if (s.isDirectory()) await walk(p);
  return m;
}
const mark = (m) => `${m.files}:${m.bytes}:${m.sig.toString(16)}`;
const pool = async (n, jobs, fn) => { const out = []; let i = 0; await Promise.all(Array.from({ length: n }, async () => { while (i < jobs.length) { const k = i++; out[k] = await fn(jobs[k]); } })); return out; };

// ---------- copying with proof ----------
const hash = (f) => new Promise((ok, no) => { const h = createHash('sha256'); fs.createReadStream(f).on('error', no).on('data', (d) => h.update(d)).on('end', () => ok(h.digest('hex'))); });
/** copyFile keeps Windows' "came from the internet" mark; the content is compared afterwards. */
async function copyTree(from, to) {
  const s = await fsp.lstat(from);
  if (s.isSymbolicLink()) throw new Error('it holds a link');
  if (s.isDirectory()) { await fsp.mkdir(to); for (const n of await fsp.readdir(from)) await copyTree(path.join(from, n), path.join(to, n)); return; }
  if (!s.isFile()) throw new Error('it holds something that is not a file');
  await fsp.copyFile(from, to, fs.constants.COPYFILE_EXCL);
  if (await hash(from) !== await hash(to)) throw new Error('the copy was not the same');
  try { await fsp.utimes(to, s.atime, s.mtime); } catch { /* a read-only file keeps the time copyFile gave it */ }
}

/** One Jettison per data folder. In this program a set; between programs a named pipe, which Windows frees by itself when its owner is gone. */
const working = new Set();
async function claim(data) {
  const key = data.toLowerCase(); if (working.has(key)) refuse('Jettison is already at work.', 409); working.add(key);
  if (process.platform !== 'win32') return () => working.delete(key);
  const s = net.createServer((c) => c.destroy()), e = await new Promise((ok) => { s.once('error', ok); s.listen('\\\\.\\pipe\\wingman-jettison-' + createHash('sha256').update(key).digest('hex').slice(0, 24), () => ok(null)); });
  if (e) { working.delete(key); refuse(e.code === 'EADDRINUSE' || e.code === 'EACCES' ? 'Another Jettison is at work. Wait until it is finished.' : 'Jettison could not start: ' + e.message, 409); }
  return () => new Promise((ok) => s.close(() => { working.delete(key); ok(); }));
}

export function createJettison({ data = DATA_DIR, pc, now = Date.now, say = () => {}, crash = () => {} } = {}) {
  const at = (...a) => path.join(data, 'jettison', ...a); let ctx = null, busy = false;
  const cut = (x) => { try { crash(x); } catch (e) { e.cut = true; throw e; } };                                     // tests stop the program here
  const facts = async () => {
    if (pc === undefined && process.platform !== 'win32') refuse('Jettison works on Windows only for now.', 501);
    const c = { ...(pc || await thisPc(data)) }; c.data = real(data); c.holdDays = Number(c.holdDays) > 0 ? Number(c.holdDays) : 7;
    if (c.hold && !(typeof c.hold === 'string' && path.isAbsolute(c.hold))) refuse('The holding folder in jettison.json is not usable: ' + c.hold);
    c.hold = spelled(c.hold || path.join(c.data, 'jettison', 'held')); c.downloads = c.downloads.filter((d) => !linkOnTheWay(d)).map(spelled);
    if ([c.home, c.local, c.roaming, c.temp, c.windir, c.drive].some((d) => within(d, c.hold)) || [c.temp, c.windir, ...c.downloads].some((d) => within(c.hold, d))) refuse('The holding folder in jettison.json is not usable: ' + c.hold);
    return c;
  };
  async function alone(fn) { fs.mkdirSync(at(), { recursive: true }); const free = await claim(real(data)); try { ctx = await facts(); busy = true; return await fn(); } finally { busy = false; await free(); } }

  // ---------- the guard: asked again before every single rename ----------
  const guard = (p) => { const l = lockedBy(p, ctx); if (l) return 'Locked: ' + l; const j = linkOnTheWay(p); return j ? 'It is a link to another place' : null; };
  const BLOCKED = 'A program is using it, or Windows protects it';

  // ---------- removing ----------
  const journal = () => { const j = read(at('journal.json'), []); return Array.isArray(j) ? j : []; };
  const wipe = async (p) => { try { await fsp.rm(p, { recursive: true, force: true, maxRetries: 3, retryDelay: 150 }); } catch { /* the caller looks what is left */ } return !there(p); };
  /** Something the user still needs goes back under its own name, or a free one next to it. */
  const bringBack = async (x) => { try { return await place(x.trash, x.from); } catch { return null; } };
  /** Rename everything, then delete. together: if one thing can't be renamed, all go back. expect: put it back when the content is no longer this.
      The journal lets the next run finish after a crash: an entry with expect is compared first, one without may go.
      pending: the user's newer version could not be put back yet; the next run does it. */
  async function remove(units, { together = false, expect } = {}) {
    const out = []; let why = '', missed = 0, pending = false;
    const forget = (trash) => quiet(() => save(at('journal.json'), journal().filter((x) => x?.trash !== trash)));
    const back = async (x) => { if (there(x.u)) return; try { await fsp.rename(x.trash, x.u); forget(x.trash); } catch { /* stays in the journal */ } };
    for (const u of units) {
      const no = guard(u), trash = path.join(path.dirname(u), '.jettison-' + hex(6)); let bad = no;
      if (!no) { save(at('journal.json'), [...journal(), { from: u, trash, ...(expect && { expect }) }]); try { await fsp.rename(u, trash); } catch (e) { forget(trash); if (e.code === 'ENOENT') continue; bad = BLOCKED; } }
      if (!bad && expect) {
        const m = await measure(trash);
        if (!m || mark(m) !== expect) {
          let to = null; for (let i = 0; i < 10 && !(to = await bringBack({ from: u, trash })); i++) await new Promise((ok) => setTimeout(ok, 200));
          bad = 'It changed while it was being copied'; if (!to) { pending = true; bad += '. The newer version is open in a program and comes back at the next run'; } else { if (there(trash)) quiet(() => save(at('journal.json'), journal().map((x) => (x?.trash === trash ? { from: u, trash } : x)))); else forget(trash); if (to !== u) bad += ', and is back as ' + path.basename(to); }
        } else if (!quiet(() => save(at('journal.json'), journal().map((x) => (x?.trash === trash ? { from: u, trash } : x))))) { pending = true; bad = 'The old copy goes at the next run'; }      // from here on it may be half deleted
      }
      if (!bad) { out.push({ u, trash, left: 0 }); continue; }
      why = bad; missed++; if (together) { for (const x of out.reverse()) await back(x); return { gone: [], why, missed: units.length, left: 0, pending }; }
    }
    cut('renamed'); let left = 0;
    for (const x of out) { if (await wipe(x.trash)) forget(x.trash); else left += x.left = (await measure(x.trash))?.bytes || 0; }
    return { gone: out, why, missed, left, pending };
  }

  // ---------- the holding folder ----------
  // held/<id>/held.json (and a second copy) says what lies in held/<id>/<n>/. A part is: start (about to be renamed) -> done, or on another drive
  // start -> copying -> done. back: the temporary name while it is being restored. restored: back in place, its copy still has to go.
  const places = () => [...new Set([ctx.hold, ...[read(at('places.json'), [])].flat().filter((d) => typeof d === 'string' && path.isAbsolute(d))])];
  const folder = (h) => path.join(h.place, h.id), partAt = (h, p) => path.join(folder(h), String(p.n), path.basename(p.from));
  const num = Number.isFinite;
  const sound = (h, id) => h && h.id === id && num(h.at) && num(h.until) && typeof h.name === 'string' && Array.isArray(h.parts) && h.parts.every((p) => p && Number.isInteger(p.n) && p.n > 0 && typeof p.from === 'string' && path.isAbsolute(p.from) && path.basename(p.from) && num(p.bytes) && num(p.files) && ['start', 'copying', 'done', 'restored'].includes(p.state));
  /** Every hold, in every folder ever used. One whose record can't be read is reported, never deleted. */
  function holds(where = places()) {
    const out = [];
    for (const place of where) {
      let names = []; try { names = fs.readdirSync(place); } catch { /* not there, or its drive is away */ }
      for (const id of names.filter((n) => HELD.test(n))) {
        const h = ['held.json', 'held-2.json'].map((f) => read(path.join(place, id, f), null)).find((x) => sound(x, id));
        if (h) out.push({ ...h, place }); else { let inside = []; try { inside = fs.readdirSync(path.join(place, id)); } catch { /* protected */ } if (inside.some((n) => /^\d+$/.test(n))) out.push({ id, place, damaged: true, parts: [] }); }
      }
    }
    return out;
  }
  const good = () => holds().filter((h) => !h.damaged);
  const keep = (h) => { if (!h.parts.length) return fs.rmSync(folder(h), { recursive: true, force: true }); const { place, ...o } = h; save(path.join(folder(h), 'held.json'), o); save(path.join(folder(h), 'held-2.json'), o); };
  const strike = (h, p) => { h.parts.splice(h.parts.indexOf(p), 1); };

  /** After an error or a crash: is this part here, there, or both? */
  async function settle(h, p) {
    const to = partAt(h, p), here = there(p.from), copy = there(to);
    const back = typeof p.back === 'string' && TRASH.test(path.basename(p.back)) && path.dirname(p.back) === path.dirname(p.from) && there(p.back) ? p.back : null;
    if (back && (lockedBy(p.from, ctx) || linkOnTheWay(path.dirname(back)))) return;                                 // out of reach now: the record stays, so it is not forgotten
    if (p.state === 'start') { if (copy) p.state = 'done'; else strike(h, p); }                                       // a rename is all or nothing; something new may already have the old name
    else if (p.state === 'copying') {
      if (here) { if (await wipe(path.dirname(to))) strike(h, p); }                                                    // the original is still there: the half copy goes
      else if (!copy) strike(h, p);
      else {                                                                                                           // cut off before it was proven
        p.state = 'done'; p.incomplete = true; }
    } else if (p.state === 'restored') { const clear = !back || await wipe(back); if (await wipe(path.dirname(to)) && clear) strike(h, p); }
    else {
      if (back) { if (copy) await wipe(back); else { try { await fsp.mkdir(path.dirname(to), { recursive: true }); await fsp.rename(back, to); } catch { return; } } }      // still blocked: the next run tries again
      if (back && there(back)) return;
      delete p.back; if (!there(to)) strike(h, p);
    }
    quiet(() => keep(h));
  }
  async function recover() {
    const left = [];
    for (const x of journal()) {
      if (typeof x?.trash !== 'string' || !TRASH.test(path.basename(x.trash)) || typeof x.from !== 'string' || path.dirname(x.trash) !== path.dirname(x.from) || !there(x.trash)) continue;    // not ours: forget it, touch nothing
      if (guard(x.from)) { left.push(x); continue; }                                                                   // out of reach now
      if (x.expect) { const m = await measure(x.trash); if (!m || mark(m) !== x.expect) { if (!(await bringBack(x))) left.push(x); else if (there(x.trash)) left.push({ from: x.from, trash: x.trash }); continue; } }      // a second name of a file that is back may go
      if (!(await wipe(x.trash))) left.push(x.expect ? { from: x.from, trash: x.trash } : x);
    }
    save(at('journal.json'), left);
    for (const h of good()) for (const p of [...h.parts]) if (p.state !== 'done' || p.back || !there(partAt(h, p))) await settle(h, p);
  }
  /** One thing into the holding folder. The original goes only after its copy is proven. */
  async function hold(h, unit, before) {
    const no = guard(unit); if (no) return { ok: false, why: no };
    const p = { n: h.next = (h.next || 0) + 1, from: unit, bytes: before.bytes, files: before.files, state: 'start' }, to = partAt(h, p); h.parts.push(p);
    const undo = async (why) => { await settle(h, p); return { ok: h.parts.includes(p) && p.state === 'done', why }; };
    try {
      keep(h); await fsp.mkdir(path.dirname(to), { recursive: true });
      try { await fsp.rename(unit, to); cut('held'); p.state = 'done'; quiet(() => keep(h)); return { ok: true }; } catch (e) { if (e.code !== 'EXDEV') throw e; }
      p.state = 'copying'; keep(h); await copyTree(unit, to); cut('copied');
      const same = await measure(to); if (!same || same.files !== before.files || same.bytes !== before.bytes) return undo('It changed while it was being copied');
      const after = await measure(unit); if (!after || mark(after) !== mark(before)) return undo('It changed while it was being copied');
      p.state = 'done'; keep(h);
    } catch (e) { if (e.cut) throw e; return undo(/^(EPERM|EBUSY|EACCES)$/.test(e.code) ? BLOCKED : 'It could not be held: ' + e.message); }
    let r; try { r = await remove([unit], { expect: mark(before) }); } catch (e) { if (e.cut) throw e; r = { gone: [], why: 'It could not be held: ' + e.message }; }
    if (!r.gone.length && !r.pending && there(unit)) { p.state = 'copying'; return undo(r.why || BLOCKED); }
    return { ok: true, why: r.why };
  }
  /** Let a hold go. Its record goes last, so what is stuck stays in the list. */
  async function drop(h) { let bytes = 0; for (const p of [...h.parts]) if (await wipe(path.dirname(partAt(h, p)))) { bytes += p.bytes; strike(h, p); } quiet(() => keep(h)); return bytes; }
  async function purge() { for (const h of good()) if (h.until <= now() && !h.parts.some((p) => p.back)) await drop(h); }
  const heldList = () => holds().map((h) => { const ps = h.parts.filter((p) => p.state === 'done'); return h.damaged ? { id: h.id, name: 'Unreadable record', damaged: true, place: folder(h), at: 0, until: null, bytes: 0, count: 0, examples: [] } : { id: h.id, item: h.item, name: h.name, at: h.at, until: h.until, bytes: ps.reduce((a, p) => a + p.bytes, 0), count: ps.length, incomplete: ps.some((p) => p.incomplete), examples: ps.slice(0, 5).map((p) => p.from) }; }).filter((h) => h.damaged || h.count).sort((a, b) => b.at - a.at);
  const free = (d) => { if (ctx.room) return ctx.room(d); try { const s = fs.statfsSync(d); return { free: s.bavail * s.bsize, total: s.blocks * s.bsize }; } catch { return null; } };
  const nearest = (d) => { while (!there(d) && path.dirname(d) !== d) d = path.dirname(d); return d; };

  // ---------- looking ----------
  /** The single things an entry would touch now, with what speaks against it. */
  async function look(e, running, seen) {
    const units = []; let skipped = 0, unreadable = 0, reason = '';
    const skip = (t) => { skipped++; reason ||= t; return false; };
    for (const part of e.parts) {
      if (!there(part) || linkOnTheWay(part)) continue;                         // a link's content lives elsewhere, and often on another drive already
      if (seen) { try { const s = fs.lstatSync(part, { bigint: true }), k = s.dev + ':' + s.ino; if (s.ino && seen.has(k)) continue; seen.add(k); } catch { /* measured below */ } }     // inside the Claude app one folder can show up under two names
      if (e.whole || e.kind === 'info') { units.push(part); continue; }
      let names; try { names = await fsp.readdir(part); } catch { unreadable++; continue; }
      units.push(...names.filter((n) => !e.skip?.test(n) && (e.kind === 'cache' || !TRASH.test(n))).map((n) => path.join(part, n)));
    }
    const rows = (await pool(8, units, async (u) => ({ u, m: await measure(u) }))).filter((x) => x.m);
    const good = rows.filter(({ u, m }) => {
      if (e.kind === 'info') { unreadable += m.unreadable; return true; }
      const no = guard(u); if (no) return skip(no);
      if (e.strict && m.precious) return skip(`It holds ${m.precious}`);
      if (e.kind === 'files' && (m.links || m.unreadable)) return skip(m.links ? 'It holds a link to another place' : 'Parts of it can\'t be read');
      return !(e.olderThan && now() - m.touched < e.olderThan);
    });
    const sum = (k) => good.reduce((a, x) => a + x.m[k], 0), last = good.reduce((a, x) => Math.max(a, e.kind === 'files' ? x.m.touched : x.m.newest), 0);
    const open = e.programs?.length ? (running ? e.programs.find((x) => running.has(x)) : '?') : null;
    const why = e.kind === 'info' ? '' : e.admin && !ctx.admin ? 'Needs administrator rights' : open === '?' ? 'Windows did not say which programs are running' : open ? `${open.replace(/\.exe$/, '')} is running` : e.unfinished ? 'Still downloading' : !e.olderThan && last && now() - last < BUSY ? 'In use a moment ago' : '';
    return { good, skipped, reason, unreadable, bytes: sum('bytes'), files: sum('files'), last, busy: why };
  }

  async function scan() {
    return alone(async () => {
      await recover(); await purge(); say('Looking at the known places');
      const list = await entries(ctx), running = await ctx.programs(), seen = new Set(), items = [], secret = {}; let n = 0;
      await pool(3, list, async (e) => {
        const r = await look(e, running, seen); say(`Measured ${++n} of ${list.length}`);
        if (!r.good.length && !(e.kind === 'info' || e.admin) || (r.bytes < (ctx.min ?? 1e6) && e.group !== 'downloads' && !r.unreadable)) return;
        secret[e.id] = Object.fromEntries(r.good.map(({ u, m }) => [u, mark(m)]));
        // ticked in advance: only what is safe, free right now, and (when it costs a long download) not used this week
        const tick = !r.busy && (e.kind === 'cache' ? !e.costs || now() - r.last > 7 * DAY : e.kind === 'files' && !!e.tick);
        items.push({ id: e.id, group: e.group, kind: e.kind, name: e.name, note: e.note, bytes: r.bytes, files: r.files, last: r.last, count: r.good.length, examples: r.good.sort((a, b) => b.m.bytes - a.m.bytes).slice(0, 4).map((x) => x.u), busy: r.busy, tick, leftAlone: r.skipped, partly: !!r.unreadable });
      });
      items.push(...((await ctx.systemFiles?.(ctx.drive)) || []).map((x) => ({ files: 1, last: 0, count: 1, examples: [], busy: '', tick: false, leftAlone: 0, partly: false, ...x })));
      items.sort((a, b) => b.bytes - a.bytes);
      const s = { id: 's-' + hex(8), at: now(), drive: { name: ctx.drive, ...free(ctx.drive), holdHere: within(ctx.hold, ctx.drive) }, items }; save(at('scan.json'), { ...s, secret }); return s;
    });
  }
  const lastScan = () => { const s = read(at('scan.json'), null); if (s) delete s.secret; return s; };

  // ---------- cleaning ----------
  async function clean({ scan: id, items } = {}) {
    return alone(async () => {
      const s = read(at('scan.json'), null);
      if (!s || s.id !== id) refuse('This list is not the newest one. Scan again.', 409);
      if (!(now() - s.at < SCAN_GOOD_FOR)) refuse('This list is older than a day. Scan again.', 409);
      if (!Array.isArray(items) || !items.length) refuse('Nothing was chosen.');
      const ids = [...new Set(items)], known = new Map(s.items.map((i) => [i.id, i]));
      for (const i of ids) if (!known.has(i)) refuse('This is not in the list: ' + String(i).slice(0, 80)); else if (known.get(i).kind === 'info') refuse(known.get(i).name + ' is only shown, never cleaned.');
      await recover(); await purge();
      const before = free(ctx.drive), list = new Map((await entries(ctx)).map((e) => [e.id, e])), did = [], seen = new Set();
      const one = async (i, row) => {
        const e = list.get(i), k = known.get(i); if (!e || e.kind !== k.kind) { row.text = 'It is already gone'; return; }
        say((e.kind === 'cache' ? 'Clearing ' : 'Holding ') + e.name);
        const r = await look(e, await ctx.programs(), seen); if (r.busy) { row.text = r.busy; return; }                  // asked again: a lot can start in a day
        if (!r.good.length) { row.skipped = r.skipped; row.text = r.skipped ? 'Left alone: ' + r.reason : 'It is already gone'; return; }
        let why = '', left = 0;
        if (e.kind === 'cache') {
          const x = await remove(r.good.map((g) => g.u), { together: !!e.whole }), size = new Map(r.good.map((g) => [g.u, g.m.bytes]));     // whole: one open file means the app runs, so all of it stays
          row.bytes = Math.max(0, x.gone.reduce((a, g) => a + size.get(g.u), 0) - x.left); row.skipped = x.missed; left = x.left; why = x.why; row.ok = x.gone.length > 0;
        } else {
          const same = r.good.filter(({ u, m }) => s.secret[i]?.[u] === mark(m)); row.skipped = r.good.length - same.length; if (row.skipped) why = 'It changed since the scan';
          const need = same.reduce((a, x) => a + x.m.bytes, 0), room = free(nearest(ctx.hold)), away = !within(ctx.hold, ctx.drive);
          if (away && room && room.free - need < room.total * 0.15) { row.text = 'Not enough room in the holding folder ' + ctx.hold; return; }
          const h = { id: `h-${Math.floor(now()).toString(36)}-${hex(4)}`, place: ctx.hold, item: i, name: e.name, at: now(), until: now() + ctx.holdDays * DAY, parts: [] };
          save(at('places.json'), places());
          for (const { u, m } of same) { const x = await hold(h, u, m); if (x.ok) { row.ok = true; row.bytes += m.bytes; why ||= x.why || ''; row.held = { id: h.id, until: h.until }; } else { why = x.why; row.skipped++; } }
        }
        row.text = row.ok ? (e.kind === 'cache' ? 'Cleared' : `Held for ${ctx.holdDays} days`) + (row.skipped ? `. ${row.skipped} left: ${why}` : why ? '. ' + why : '') + (left ? '. The rest goes at the next run' : '') : why || 'It is already gone';
      };
      for (const i of ids) {
        const row = { id: i, name: known.get(i).name, ok: false, bytes: 0, held: null, text: '', skipped: 0 }; did.push(row);
        try { await one(i, row); } catch (e) { if (e.cut) throw e; row.text = (row.ok ? 'Partly done: ' : 'It did not work: ') + e.message; }                    // one bad item never hides what happened to the others
      }
      const after = free(ctx.drive), out = { at: now(), scan: id, did, bytes: did.reduce((a, r) => a + r.bytes, 0), freed: before && after ? Math.max(0, after.free - before.free) : null, drive: { name: ctx.drive, ...after, holdHere: within(ctx.hold, ctx.drive) } };
      quiet(() => save(at('last.json'), out)); quiet(() => fs.rmSync(at('scan.json'), { force: true })); return out;                          // a list is good for one clean
    });
  }

  // ---------- held things ----------
  const find = (id) => { const h = holds().find((x) => x.id === id) || refuse('This is no longer held.', 404); if (h.damaged) refuse('Its record can\'t be read. The files are in ' + folder(h), 409); return h; };
  /** Give the thing its name. Never over something else: a plain rename on Windows would replace a file without a word. */
  async function place(half, from) {
    const { dir, name, ext } = path.parse(from), isFile = (await fsp.lstat(half)).isFile();
    for (let i = 0; i < 1000; i++) {
      const to = i ? path.join(dir, `${name} (restored${i > 1 ? ' ' + i : ''})${ext}`) : from; if (there(to)) continue;
      if (isFile) try { await fsp.link(half, to); await fsp.unlink(half).catch(() => {}); return to; } catch (e) { if (e.code === 'EEXIST') continue; }                      // no hard links on this drive: the way below
      if (!there(to)) { fs.renameSync(half, to); return to; }
    }
    throw new Error('no free name');
  }
  async function restore(id) {
    return alone(async () => {
      await recover(); const h = find(id), did = [];
      for (const p of h.parts.filter((x) => x.state === 'done')) {
        if (p.back) { did.push({ from: p.from, ok: false, text: 'It could not be put back: ' + BLOCKED }); continue; }           // its last restore is still stuck
        const src = partAt(h, p), dir = path.dirname(p.from), half = path.join(dir, '.jettison-' + hex(6));
        if (lockedBy(p.from, ctx) || linkOnTheWay(dir)) { did.push({ from: p.from, ok: false, text: 'Its old place is not available' }); continue; }
        try {
          p.back = half; keep(h); await fsp.mkdir(dir, { recursive: true });
          try { await fsp.rename(src, half); } catch (e) { if (e.code !== 'EXDEV') throw e; await copyTree(src, half); }
          cut('half'); const to = await place(half, p.from); cut('restored');
          p.state = 'restored'; if (!there(half)) delete p.back; quiet(() => keep(h)); did.push({ from: p.from, to, ok: true, text: to === p.from ? 'Back in its place' : 'Back as ' + path.basename(to) });
          await settle(h, p);
        } catch (e) { if (e.cut) throw e; await settle(h, p); did.push({ from: p.from, ok: false, text: 'It could not be put back: ' + (/^(EPERM|EBUSY|EACCES)$/.test(e.code) ? BLOCKED : e.message) }); }
      }
      return { id, did, left: h.parts.filter((p) => p.state === 'done').length };
    });
  }
  /** The user's own "delete it now". */
  const discard = (id) => alone(async () => { await recover(); const h = find(id); if (h.parts.some((p) => p.back)) refuse(BLOCKED, 409); await drop(h); return { id, left: h.parts.length }; });
  const held = () => (busy ? Promise.resolve(heldList()) : facts().then((c) => { if (!busy) ctx = c; return heldList(); }));

  return { scan, clean, restore, discard, held, lastScan, last: () => read(at('last.json'), null), busy: () => busy };
}
