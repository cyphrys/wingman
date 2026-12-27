// Jettison engine on a fake PC full of traps: the locks, the list, clean, hold, restore, expiry, crashes, links, open files.
// Nothing outside <testDataDir> is read or written.   Usage: node test/t18-jettison.mjs <testDataDir>
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { createJettison } from '../src/jettison.mjs';
import { lockedBy } from '../src/jettison-catalog.mjs';

fs.rmSync(process.argv[2], { recursive: true, force: true }); fs.mkdirSync(process.argv[2], { recursive: true });
const T = fs.realpathSync.native(process.argv[2]), WIN = process.platform === 'win32', DAY = 864e5;
const ok = (c, m) => { console.log((c ? 'PASS ' : 'FAIL ') + m); if (!c) process.exitCode = 1; };
const no = async (fn, re, m) => { try { await fn(); ok(false, m + ' (it was not refused)'); } catch (e) { ok(re.test(e.message), m + (re.test(e.message) ? '' : ': ' + e.message)); } };
const has = (p) => { try { fs.lstatSync(p); return true; } catch { return false; } };
const put = (p, text = 'x'.repeat(2000), days = 30) => { fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, text); const t = new Date(Date.now() - days * DAY); fs.utimesSync(p, t, t); for (let d = path.dirname(p); d.startsWith(T) && d !== T; d = path.dirname(d)) fs.utimesSync(d, t, t); return p; };
const all = (d) => { const out = []; const go = (x) => { for (const e of fs.readdirSync(x, { withFileTypes: true })) { const q = path.join(x, e.name); if (e.isDirectory()) go(q); else out.push(path.relative(d, q) + '|' + (e.isFile() ? fs.readFileSync(q, 'utf8').slice(0, 50) + fs.statSync(q).size : 'link')); } }; go(d); return out.sort(); };

/** One fake PC. files() lists everything on its C:, so a test can compare before and after. */
let n = 0;
function fakePc(more = {}) {
  const root = path.join(T, 'pc' + ++n), home = path.join(root, 'c', 'Users', 'me'), data = path.join(root, 'e', 'data'), local = path.join(home, 'AppData', 'Local'), roaming = path.join(home, 'AppData', 'Roaming');
  const running = new Set(), pc = { home, local, roaming, temp: path.join(local, 'Temp'), windir: path.join(root, 'c', 'Windows'), programData: path.join(root, 'c', 'ProgramData'), drive: path.join(root, 'c'), room: () => ({ free: 9e11, total: 1e12 }), downloads: [path.join(home, 'Downloads')], admin: false, min: 0, programs: async () => running, ...more };
  for (const d of [pc.temp, roaming, pc.windir, pc.programData, pc.downloads[0], data]) fs.mkdirSync(d, { recursive: true });
  let clock = Date.now() + DAY / 20; const crashAt = { at: null };
  const make = () => createJettison({ data, pc, now: () => clock, crash: (x) => { if (crashAt.at === x) { crashAt.at = null; throw new Error('POWER CUT'); } } });
  return { root, home, local, roaming, data, pc, running, crashAt, make, j: make(), later: (d) => { clock += d * DAY; }, c: path.join(root, 'c'), held: path.join(data, 'jettison', 'held') };
}
const electron = (dir) => { put(path.join(dir, 'Cache', 'Cache_Data', 'f_000001')); put(path.join(dir, 'Cache', 'Cache_Data', 'index')); put(path.join(dir, 'Code Cache', 'js', 'a1')); put(path.join(dir, 'GPUCache', 'data_0')); return dir; };
const precious = (dir) => [path.join('IndexedDB', 'db.log'), path.join('Local Storage', 'leveldb', '1.log'), path.join('Session Storage', '1.log'), path.join('Network', 'Cookies'), 'Local State', 'Preferences', 'config.json'].map((f) => put(path.join(dir, f), 'keep ' + f));

// ---------- 1. everything that must survive, with everything ticked ----------
{
  const P = fakePc(), { home: h, local: l, roaming: r } = P, keep = [], junk = [];
  const claude = electron(path.join(l, 'Claude-Data', 'claude_abc')), store = electron(path.join(l, 'Packages', 'Claude_abc', 'LocalCache', 'Roaming', 'Claude')), gpt = electron(path.join(l, 'Packages', 'OpenAI.ChatGPT_x', 'LocalCache', 'Roaming', 'ChatGPT')), hermes = electron(path.join(r, 'Hermes')), code = electron(path.join(r, 'Code')), glass = electron(path.join(r, 'Glass App', 'EBWebView', 'Default'));
  for (const d of [claude, store, gpt, hermes, code, glass]) { keep.push(...precious(d)); junk.push(path.join(d, 'Cache'), path.join(d, 'Code Cache'), path.join(d, 'GPUCache')); }
  keep.push(put(path.join(claude, 'claude-code-sessions', 'a', 's.json')), put(path.join(claude, 'local-agent-mode-sessions', 'x', 'Cache', 'Cache_Data', 'index')), put(path.join(claude, 'fcache', 'f')));
  const guest = electron(path.join(hermes, 'Partitions', 'hermes-embed')); keep.push(...precious(guest)); junk.push(path.join(guest, 'Cache'));
  for (const f of [['.claude', 'projects', 'p', 'chat.jsonl'], ['.claude', 'cache', 'c'], ['.claude', 'Cache', 'Cache_Data', 'index'], ['.claude', 'skills', 's', 'SKILL.md'], ['.claude', 'history.jsonl'], ['.claude.json'], ['.codex', 'auth.json'], ['.codex', 'sessions', '2026', 'a.jsonl'], ['.codex', 'archived_sessions', 'a'], ['.codex', 'memories_1.sqlite'], ['.codex', 'config.toml'], ['.codex', 'cache', 'sessions', 's.jsonl'], ['.hermes', 'memories', 'm'], ['.gemini', 'g'], ['.ssh', 'id'], ['.wingman', 'config.json'], ['.gradle', 'gradle.properties'], ['.gradle', 'wrapper', 'w'], ['.cargo', 'bin', 'cargo'], ['Documents', 'work.psd'], ['Desktop', 'Cache', 'Cache_Data', 'index']]) keep.push(put(path.join(h, ...f), 'keep ' + f.join('/')));
  keep.push(put(path.join(l, 'Temp', 'claude', 's', 'scratch.txt')), put(path.join(l, 'Temp', 'fresh.txt'), 'new', 0), put(path.join(l, 'Nous Research', 'n')), put(path.join(r, 'Telegram Desktop', 'tdata', 'key_datas')), put(path.join(r, 'Telegram Desktop', 'tdata', 'D877', 'map')));
  for (const b of [[l, 'Google', 'Chrome', 'User Data', 'Default'], [l, 'Microsoft', 'Edge', 'User Data', 'Default'], [r, 'Mozilla', 'Firefox'], [r, 'adspower_global'], [l, 'Yandex', 'YandexBrowser']]) { const d = electron(path.join(...b)); keep.push(path.join(d, 'Cache', 'Cache_Data', 'index'), ...precious(d)); }
  const odd = electron(path.join(l, 'NewBrowser', 'Default')); keep.push(put(path.join(odd, 'Bookmarks')), path.join(odd, 'Cache', 'Cache_Data', 'index'));
  const mixed = electron(path.join(r, 'MixedApp')); keep.push(put(path.join(mixed, 'Cache', 'IndexedDB', 'db')));                                       // an app that keeps its data in the cache folder
  keep.push(put(path.join(r, 'PlainApp', 'Cache', 'project.dat')));                                                                                     // "Cache" without the shape of one
  for (const f of [['.codex', '.tmp', 'marketplaces', 'm'], ['.codex', 'cache', 'codex_apps_tools', 't'], ['.gradle', 'caches', 'modules-2', 'm'], ['.nuget', 'packages', 'p', 'sessions', 'x.dll'], ['.cache', 'codex-runtimes', 'a.previous-1', 'x']]) junk.push(put(path.join(h, ...f)));
  junk.push(put(path.join(l, 'pip', 'cache', 'http', 'a')), put(path.join(r, 'Telegram Desktop', 'tdata', 'user_data', 'cache', '1', 'b')), put(path.join(r, 'Telegram Desktop', 'tdata', 'user_data#2', 'media_cache', 'b')));
  const text = new Map(keep.map((f) => [f, fs.readFileSync(f, 'utf8')])), before = all(P.c);

  const s = await P.j.scan(); const ids = s.items.map((i) => i.id);
  ok(JSON.stringify(all(P.c)) === JSON.stringify(before), 'a scan changes nothing');
  ok(['ai-claude', 'ai-codex', 'ai-hermes', 'app-code', 'app-glass-app', 'codex-temp', 'codex-old', 'gradle', 'nuget', 'pip', 'telegram'].every((x) => ids.includes(x)), 'AI apps, other apps and build caches are found: ' + ids.join(' '));
  ok(!ids.some((x) => /chrome|google|edge|microsoft|firefox|mozilla|adspower|yandex|newbrowser|plainapp/i.test(x)), 'browsers and folders that only look like a cache are not listed');
  ok(!JSON.stringify(P.j.lastScan()).includes('secret'), 'the list that goes out holds no internal marks');
  const out = await P.j.clean({ scan: s.id, items: s.items.filter((i) => i.kind !== 'info').map((i) => i.id) });
  const lost = keep.filter((f) => !has(f) || fs.readFileSync(f, 'utf8') !== text.get(f));
  ok(!lost.length, `with everything ticked, all ${keep.length} precious files are still the same` + (lost.length ? ': LOST ' + lost.join(', ') : ''));
  const left = junk.filter(has); ok(!left.length, 'and the junk is gone' + (left.length ? ': ' + left.join(', ') : ''));
  ok(!all(P.c).some((f) => f.includes('.jettison-')), 'no half-removed folders stay behind');
  ok(out.did.every((d) => d.text) && out.bytes > 0 && P.j.last().scan === s.id, 'every item has a plain result, and it is remembered');
  ok(has(path.join(h, '.gradle', 'caches')) && has(path.join(l, 'pip', 'cache')), 'the cache folders themselves stay, empty');
  await no(() => P.j.clean({ scan: s.id, items: ['pip'] }), /not the newest/, 'a list is good for one clean');
}

// ---------- 2. the locks alone ----------
{
  const P = fakePc(), c = { ...P.pc, data: P.data, hold: P.held }, H = (...a) => path.join(P.home, ...a), L = (...a) => path.join(P.local, ...a), R = (...a) => path.join(P.roaming, ...a);
  const shut = [P.home, P.local, P.roaming, P.pc.temp, P.pc.windir, path.dirname(P.home), P.pc.drive, H('AppData'), H('.claude'), H('.CLAUDE', 'projects'), H('.claude', 'Cache'), H('.claude', 'x', '..', 'projects'), H('.codex'), H('.codex', 'cache'), H('.codex', 'sessions'), H('.codex', 'cache', 'x', 'auth.json'), H('.ssh', 'Cache'), L('Claude-Data', 'c'), L('Claude-Data', 'c', 'claude-code-sessions'), L('Claude-Data', 'c', 'IndexedDB', 'Cache'), L('Claude-Data', 'c', 'Cache', 'Cache_Data'), L('Packages', 'Claude_x'), L('Packages', 'Claude_x', 'LocalCache', 'Local', 'Android'), L('Packages', 'OpenAI.Codex_x', 'LocalState'), L('Packages'), R('Hermes'), R('Hermes', 'Partitions'), L('Temp', 'claude'), L('Temp', 'claude', 's'), P.data, path.join(P.data, 'chats.json'), P.held, path.join(P.held, 'h-1')];
  const wrong = shut.filter((p) => !lockedBy(p, c)); ok(!wrong.length, `${shut.length} paths are locked` + (wrong.length ? ': OPEN ' + wrong.join(', ') : ''));
  const open = [H('.codex', 'cache', 'x'), L('Claude-Data', 'c', 'Cache'), L('Claude-Data', 'c', 'Code Cache'), R('Hermes', 'Partitions', 'p', 'GPUCache'), L('Packages', 'Claude_x', 'LocalCache', 'Roaming', 'Claude', 'Cache'), L('Temp', 'claude-old.txt'), H('Downloads', 'a.zip'), H('.claudette')];
  const stuck = open.filter((p) => lockedBy(p, c)); ok(!stuck.length, 'and only real caches inside AI folders are open' + (stuck.length ? ': LOCKED ' + stuck.join(', ') : ''));
}

// ---------- 3. what a clean accepts ----------
{
  const P = fakePc(), dl = P.pc.downloads[0]; put(path.join(P.local, 'pip', 'cache', 'a')); put(path.join(P.pc.programData, 'Package Cache', 'a')); const file = put(path.join(dl, 'a.zip'), 'zip');
  const s = await P.j.scan(), pip = path.join(P.local, 'pip', 'cache', 'a');
  await no(() => P.j.clean({ scan: 's-other', items: ['pip'] }), /not the newest/, 'another list is refused');
  await no(() => P.j.clean({ scan: s.id, items: [] }), /Nothing was chosen/, 'an empty choice is refused');
  await no(() => P.j.clean({ scan: s.id, items: ['pip', path.join(P.home, 'Documents')] }), /not in the list/, 'a path instead of an id is refused');
  await no(() => P.j.clean({ scan: s.id, items: ['pip', 'constructor'] }), /not in the list/, 'an unknown id is refused');
  await no(() => P.j.clean({ scan: s.id, items: ['pip', 'package-cache'] }), /only shown/, 'an info row is refused');
  ok(has(pip) && has(file), 'and one bad id stops the whole clean before anything is touched');
  P.later(1.1); await no(() => P.j.clean({ scan: s.id, items: ['pip'] }), /older than a day/, 'a list older than a day is refused'); ok(has(pip), 'and nothing was touched');
}

// ---------- 4. ticks, programs, age ----------
{
  const P = fakePc(), dl = P.pc.downloads[0]; put(path.join(P.local, 'pip', 'cache', 'a')); put(path.join(P.home, '.gradle', 'caches', 'a'), 'g', 2); put(path.join(P.local, 'uv', 'cache', 'a'), 'u', -1 / 20); electron(path.join(P.roaming, 'Code')); put(path.join(P.pc.temp, 'Photoshop Temp123'), 'scratch'); put(path.join(dl, 'a.zip')); put(path.join(dl, 'b.crdownload')); put(path.join(dl, 'Telegram Desktop', 'c.jpg')); put(path.join(dl, 'desktop.ini')); put(path.join(P.pc.windir, 'Temp', 'w'));
  P.running.add('code.exe').add('photoshop.exe');
  let s = await P.j.scan(); const i = (id) => s.items.find((x) => x.id === id), dls = s.items.filter((x) => x.group === 'downloads');
  ok(i('pip').tick && !i('gradle').tick && !i('uv').tick, 'ticked in advance: a quiet cache, not a big one used this week, not one in use now');
  ok(/code is running/.test(i('app-code').busy) && !i('app-code').tick && /photoshop is running/.test(i('photoshop-scratch').busy), 'a running program is named and its item is not ticked');
  ok(dls.map((x) => x.name).sort().join() === 'a.zip,b.crdownload,c.jpg' && dls.every((x) => !x.tick), 'downloads are single rows, from app folders too, and never ticked');
  ok(/administrator/.test(i('windows-temp').busy), "Windows' own folders say that they need administrator rights");
  const out = await P.j.clean({ scan: s.id, items: ['app-code', 'photoshop-scratch', 'uv', dls.find((x) => /crdownload/.test(x.name)).id, 'windows-temp'] });
  ok(out.did.every((d) => !d.ok && d.text) && out.bytes === 0 && has(path.join(P.roaming, 'Code', 'Cache')) && has(path.join(dl, 'b.crdownload')), 'whatever is in use stays, even when chosen');
  s = await P.j.scan(); P.running.add('pip.exe'); await P.j.clean({ scan: s.id, items: ['pip'] }); ok(has(path.join(P.local, 'pip', 'cache', 'a')), 'a program started after the scan counts too');
  const blind = createJettison({ data: path.join(P.root, 'e', 'data2'), pc: { ...P.pc, programs: async () => null } }), b = await blind.scan(); ok(/did not say/.test(b.items.find((x) => x.id === 'app-code').busy), 'when Windows does not name the running programs, nothing is assumed closed');
}

// ---------- 5. hold and restore ----------
for (const other of [false, true]) {
  const P = fakePc(), dl = P.pc.downloads[0], how = other ? 'another drive' : 'the same drive', rename = fs.promises.rename;
  // another drive: Windows refuses a rename between drives, and the engine has to copy
  if (other) fs.promises.rename = async (a, b) => { if (path.resolve(a).startsWith(P.held) !== path.resolve(b).startsWith(P.held)) throw Object.assign(new Error('EXDEV'), { code: 'EXDEV' }); return rename(a, b); };
  try {
    put(path.join(dl, 'job', 'deep', 'a.txt'), 'hello'); put(path.join(dl, 'job', 'b.txt'), 'world'); fs.mkdirSync(path.join(dl, 'job', 'empty')); const pic = put(path.join(dl, 'pic.jpg'), 'pic'); put(path.join(P.pc.temp, 'old.tmp'));
    const s = await P.j.scan(), id = (nm) => s.items.find((x) => x.name === nm).id, was = all(dl); put(pic, 'pic changed', 0.5);
    const out = await P.j.clean({ scan: s.id, items: [id('job'), id('pic.jpg')] }), row = (x) => out.did.find((d) => d.id === x);
    ok(row(id('job')).ok && !has(path.join(dl, 'job')) && has(P.held), `${how}: a folder goes into the holding folder`);
    ok(!row(id('pic.jpg')).ok && /changed since/.test(row(id('pic.jpg')).text) && fs.readFileSync(pic, 'utf8') === 'pic changed', `${how}: a file that changed since the scan stays`);
    // a file made during the test counts as fresh by its creation date, whatever its other dates say
    ok(!s.items.some((x) => x.id === 'temp'), `${how}: a temp file that was only just put there is not listed, however old its date is`);
    const h = await P.j.held(); ok(h.length === 1 && h[0].name === 'job' && Math.round((h[0].until - h[0].at) / DAY) === 7 && h[0].bytes === 10, `${how}: it is held for 7 days`);
    const back = await P.j.restore(h[0].id); ok(back.left === 0 && back.did[0].ok && JSON.stringify(all(path.join(dl, 'job'))) === JSON.stringify(was.filter((x) => x.startsWith('job')).map((x) => x.slice(4))) && has(path.join(dl, 'job', 'empty')) && !(await P.j.held()).length, `${how}: Restore brings it back exactly, empty folders too`);
    const s2 = await P.j.scan(); await P.j.clean({ scan: s2.id, items: [s2.items.find((x) => x.name === 'job').id] }); put(path.join(dl, 'job'), 'something newer');
    const b2 = await P.j.restore((await P.j.held())[0].id); ok(fs.readFileSync(path.join(dl, 'job'), 'utf8') === 'something newer' && fs.readFileSync(path.join(dl, 'job (restored)', 'b.txt'), 'utf8') === 'world' && /restored/.test(b2.did[0].text), `${how}: Restore never overwrites something newer`);
    await no(() => P.j.restore('h-1-00000000'), /no longer held/, `${how}: an unknown held thing is refused`); await no(() => P.j.discard('..'), /no longer held/, `${how}: a path is not a held thing`);
  } finally { fs.promises.rename = rename; }
}
{
  const P = fakePc(), dl = P.pc.downloads[0], f = put(path.join(dl, 'a.zip')); const zip = (x) => x.items.find((i) => i.name === 'a.zip').id; let s = await P.j.scan(); P.pc.room = () => ({ free: 1e9, total: 1e12 });
  const full = await P.j.clean({ scan: s.id, items: [zip(s)] }); ok(!full.did[0].ok && /Not enough room/.test(full.did[0].text) && has(f), 'without room in the holding folder the file stays'); P.pc.room = () => ({ free: 9e11, total: 1e12 });
  s = await P.j.scan(); await P.j.clean({ scan: s.id, items: [zip(s)] });
  P.later(6.9); await P.j.scan(); ok((await P.j.held()).length === 1, 'after 6.9 days it is still held'); P.later(0.2); await P.j.scan(); ok(!(await P.j.held()).length && !has(f) && !fs.readdirSync(P.held).length, 'after 7 days the next scan lets it go');
  put(path.join(P.pc.temp, 'old.tmp')); put(path.join(P.pc.temp, 'claude', 'x')); P.later(8); s = await P.j.scan(); ok(s.items.find((x) => x.id === 'temp').tick, 'temp files count as old once nothing touched them for 7 days'); const o = await P.j.clean({ scan: s.id, items: ['temp'] }); ok(o.did[0].held && !has(path.join(P.pc.temp, 'old.tmp')) && has(path.join(P.pc.temp, 'claude', 'x')), 'and are held, while the scratch files of Claude chats stay');
  await P.j.discard((await P.j.held())[0].id); ok(!(await P.j.held()).length, 'a held thing can be let go early by the user');
}

// ---------- 6. links ----------
{
  const P = fakePc(), out = path.join(P.root, 'e', 'elsewhere'), kept = put(path.join(out, 'model.bin'), 'model'), link = (at) => { fs.mkdirSync(path.dirname(at), { recursive: true }); fs.symlinkSync(out, at, 'junction'); };
  link(path.join(P.local, 'npm-cache')); link(path.join(P.local, 'pip', 'cache', 'inside')); put(path.join(P.local, 'pip', 'cache', 'a')); link(path.join(P.local, 'pip', 'cache', 'sub', 'deep')); link(path.join(P.pc.downloads[0], 'link')); link(path.join(P.pc.downloads[0], 'folder', 'link')); fs.symlinkSync(P.local, path.join(P.local, 'Application Data'), 'junction');
  link(path.join(P.home, '.gradle')); put(path.join(out, 'caches', 'g')); P.later(8);
  const s = await P.j.scan(), ids = s.items.map((i) => i.id); ok(!ids.includes('npm') && !ids.includes('gradle') && !s.items.some((i) => i.name === 'link'), 'a cache that was moved to another drive by a link is not listed, also when the link is higher up');
  await P.j.clean({ scan: s.id, items: s.items.filter((i) => i.kind !== 'info').map((i) => i.id) });
  ok(has(path.join(P.local, 'pip', 'cache', 'inside')) && !has(path.join(P.local, 'pip', 'cache', 'sub')) && !has(path.join(P.local, 'pip', 'cache', 'a')) && has(kept) && has(path.join(out, 'caches', 'g')) && has(path.join(P.local, 'npm-cache')), 'cleaning a cache never touches what a link inside it points to');
  ok(has(path.join(P.pc.downloads[0], 'folder', 'link')), 'a downloaded folder with a link inside is left alone');
}

// ---------- 7. power cuts ----------
{
  const P = fakePc(), dl = P.pc.downloads[0], cut = async (at, items) => { const s = await P.j.scan(); P.crashAt.at = at; await no(() => P.j.clean({ scan: s.id, items: items(s) }), /POWER CUT/, `power cut (${at})`); P.j = P.make(); };
  put(path.join(P.local, 'pip', 'cache', 'big', 'a')); await cut('renamed', () => ['pip']); ok(fs.readdirSync(path.join(P.local, 'pip', 'cache')).some((x) => x.startsWith('.jettison-')), 'leaves a renamed cache');
  await P.j.scan(); ok(!fs.readdirSync(path.join(P.local, 'pip', 'cache')).length, 'the next scan finishes the job');
  put(path.join(dl, 'a.zip'), 'zip'); await cut('held', (s) => [s.items.find((x) => x.name === 'a.zip').id]); await P.j.scan(); let h = await P.j.held(); ok(h.length === 1 && !has(path.join(dl, 'a.zip')), 'a file that had just moved is held, not lost');
  for (const at of ['half', 'restored']) { h = await P.j.held(); P.crashAt.at = at; await P.j.restore(h[0].id).catch(() => {}); P.j = P.make(); await P.j.scan(); const n1 = has(path.join(dl, 'a.zip')), n2 = (await P.j.held()).length === 1; ok(n1 !== n2 && !fs.readdirSync(dl).some((x) => x.startsWith('.jettison-')), `a restore cut off (${at}) leaves the file in one place, under its own name`); if (n1) break; }
  // someone else's folder with our name on it, and a journal that lies
  const mine = put(path.join(P.home, 'Documents', 'thesis.docx')); fs.writeFileSync(path.join(P.data, 'jettison', 'journal.json'), JSON.stringify([{ from: path.join(P.home, 'Documents', 'x'), trash: mine }, { from: path.join(P.home, '.claude', 'projects'), trash: path.join(P.home, '.claude', '.jettison-000000000000') }, { trash: P.home }, null])); const pr = put(path.join(P.home, '.claude', '.jettison-000000000000', 'chat')); await P.j.scan(); ok(has(mine) && has(pr), 'a damaged journal deletes nothing');
}

// ---------- 8. one at a time ----------
{
  const P = fakePc(); put(path.join(P.local, 'pip', 'cache', 'a'));
  const a = P.j.scan(); await no(() => P.j.scan(), /already at work/, 'a second scan at the same time is refused'); await a;
  const k = P.make(), two = await Promise.allSettled([P.j.scan(), k.scan()]); ok(two.filter((x) => x.status === 'fulfilled').length === 1, 'also when Jettison was opened twice in one program');
  if (WIN) {
    const job = path.join(P.root, 'other.mjs'); fs.writeFileSync(job, `import { createJettison } from ${JSON.stringify(pathToFileURL(path.join(import.meta.dirname, '..', 'src', 'jettison.mjs')).href)};\nconst pc = JSON.parse(process.argv[2]); pc.programs = async () => { console.log('in'); await new Promise((r) => setTimeout(r, 20000)); return new Set(); };\nawait createJettison({ data: process.argv[3], pc }).scan();`);
    const other = spawn(process.execPath, [job, JSON.stringify(P.pc), P.data], { stdio: ['ignore', 'pipe', 'inherit'], windowsHide: true }); await new Promise((r) => other.stdout.once('data', r));
    await no(() => P.j.scan(), /Another Jettison/, 'also from another program'); const gone = new Promise((r) => other.on('exit', r)); other.kill(); await gone; ok((await P.j.scan()).id, 'a program that was stopped halfway does not block the next one');
  }
}

// ---------- 9. holding folder settings ----------
{ for (const bad of ['home', 'temp', 'drive']) { const P = fakePc(); P.pc.hold = bad === 'temp' ? path.join(P.pc.temp, 'held') : P.pc[bad]; await no(() => P.j.scan(), /holding folder/, `the holding folder can't be in or around a main folder (${bad})`); } }

// ---------- 10. Windows only: open and protected files ----------
if (WIN) {
  const P = fakePc(), dir = electron(path.join(P.roaming, 'Busy App')), f = path.join(dir, 'Cache', 'Cache_Data', 'index'), dl = put(path.join(P.pc.downloads[0], 'open.pdf'), 'pdf'), ro = put(path.join(P.local, 'pip', 'cache', 'ro', 'read-only')); fs.chmodSync(ro, 0o444);
  const s = await P.j.scan(), fd = fs.openSync(f, 'r');
  // open without sharing, the way most programs do
  const holder = spawn('powershell.exe', ['-NoProfile', '-Command', '$f=[IO.File]::Open($env:JT_FILE,"Open","Read","Read"); Write-Output ready; Start-Sleep 30'], { env: { ...process.env, JT_FILE: dl }, stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true }); await new Promise((r) => holder.stdout.once('data', r));
  const o = await P.j.clean({ scan: s.id, items: ['app-busy-app', 'pip', s.items.find((x) => x.name === 'open.pdf').id] }); fs.closeSync(fd);
  ok(!o.did[0].ok && has(f) && has(path.join(dir, 'Code Cache', 'js', 'a1')) && has(path.join(dir, 'GPUCache')), 'one open file means the app runs: its whole cache stays, nothing half deleted');
  ok(!has(ro), 'read-only files in a cache go too'); ok(!o.did[2].ok && fs.readFileSync(dl, 'utf8') === 'pdf' && !(await P.j.held()).length, 'a download that is open in a program stays');
  const gone = new Promise((r) => holder.on('exit', r)); holder.kill(); await gone;
  // the "came from the internet" mark
  fs.writeFileSync(dl + ':Zone.Identifier', '[ZoneTransfer]\r\nZoneId=3'); const rename = fs.promises.rename; fs.promises.rename = async (a, b) => { if (a.startsWith(P.held) !== b.startsWith(P.held)) throw Object.assign(new Error('EXDEV'), { code: 'EXDEV' }); return rename(a, b); };
  try { const s2 = await P.j.scan(); await P.j.clean({ scan: s2.id, items: [s2.items.find((x) => x.name === 'open.pdf').id] }); ok(!has(dl), 'once closed, it can be held'); await P.j.restore((await P.j.held())[0].id); ok(/ZoneId=3/.test(fs.readFileSync(dl + ':Zone.Identifier', 'utf8')), "Windows' warning mark on downloaded files survives hold and restore"); } finally { fs.promises.rename = rename; }
}

// ---------- 11. what the independent review found (2026-12-27) ----------
const id = (s, name) => s.items.find((x) => x.name === name)?.id, rename0 = fs.promises.rename;
const drives = (P) => { fs.promises.rename = async (a, b) => { if (path.resolve(a).startsWith(P.held) !== path.resolve(b).startsWith(P.held)) throw Object.assign(new Error('EXDEV'), { code: 'EXDEV' }); return rename0(a, b); }; };
const holdOne = async (P, name = 'a.zip') => { const s = await P.j.scan(); return P.j.clean({ scan: s.id, items: [id(s, name)] }); };
const texts = (d) => all(d).map((x) => x.split('|')[1].replace(/\d+$/, ''));
const review = async (name, fn) => { try { await fn(fakePc()); } catch (e) { ok(false, name + ': ' + e.stack.split('\n').slice(0, 3).join(' ')); } finally { fs.promises.rename = rename0; } };
await review('1', async (P) => { const dl = P.pc.downloads[0], f = put(path.join(dl, 'a.zip'), 'ORIGINAL'); P.crashAt.at = 'held'; await holdOne(P).catch(() => {}); put(f, 'NEWER'); P.j = P.make(); await P.j.scan(); const h = await P.j.held(); await P.j.restore(h[0].id); ok(texts(dl).sort().join() === 'NEWER,ORIGINAL', 'power cut after the move, then the same name is downloaded again: both files live'); });
for (const kind of ['file', 'folder']) await review('2', async (P) => { const dl = P.pc.downloads[0], nm = kind === 'file' ? 'a.zip' : 'job'; put(kind === 'file' ? path.join(dl, nm) : path.join(dl, nm, 'x.txt'), 'ORIGINAL'); await holdOne(P, nm); P.j = createJettison({ data: P.data, pc: P.pc, now: () => Date.now() + DAY / 20, crash: (x) => { if (x === 'half') put(path.join(dl, nm), 'USER'); } }); const r = await P.j.restore((await P.j.held())[0].id); ok(r.did[0].ok && /restored/.test(r.did[0].to) && texts(dl).sort().join() === 'ORIGINAL,USER', `a file that arrives while a ${kind} is being restored is not overwritten`); });
await review('4', async (P) => {
  put(path.join(P.pc.downloads[0], 'a.zip'), 'ORIGINAL'); await holdOne(P); const dir = path.join(P.held, fs.readdirSync(P.held)[0]), a = path.join(dir, 'held.json'), b = path.join(dir, 'held-2.json'), good = fs.readFileSync(a, 'utf8');
  fs.writeFileSync(a, Buffer.alloc(good.length)); ok((await P.j.held())[0].name === 'a.zip', 'a record ruined by a power cut is read from its second copy');
  for (const [what, bad] of [['zeros', Buffer.alloc(9)], ['an empty part', good.replace('"parts":[', '"parts":[null,')], ['no end date', good.replace(/"until":\d+/, '"until":null')]]) { fs.writeFileSync(a, bad); fs.writeFileSync(b, bad); P.later(1); await P.j.scan(); const h = await P.j.held(); ok(h.length === 1 && h[0].damaged && texts(P.held).includes('ORIGINAL'), `an unreadable record (${what}) is shown and its files are kept`); }
  P.later(60); await P.j.scan(); ok(texts(P.held).includes('ORIGINAL'), 'even long after 7 days'); await no(async () => P.j.discard((await P.j.held())[0].id), /can't be read/, 'and it is not thrown away by a click');
});
await review('5', async (P) => { const dl = P.pc.downloads[0]; put(path.join(dl, 'job', 'a.txt'), 'AAAA'); put(path.join(dl, 'job', 'b.txt'), 'BBBB'); drives(P); const cf = fs.promises.copyFile; let k = 0; fs.promises.copyFile = async (...x) => { if (k++) throw Object.assign(new Error('CUT'), { cut: true }); return cf(...x); }; try { await holdOne(P, 'job').catch(() => {}); } finally { fs.promises.copyFile = cf; } fs.renameSync(path.join(dl, 'job'), path.join(P.home, 'moved')); P.j = P.make(); await P.j.scan(); const h = await P.j.held(); ok(!h.length || h[0].incomplete, 'a copy cut off halfway is never shown as whole'); });
await review('6', async (P) => { const dl = P.pc.downloads[0], b = path.join(dl, 'job', 'b.txt'); put(path.join(dl, 'job', 'future.txt'), 'F', -40); put(b, 'BBBB'); P.later(60); drives(P); const ut = fs.promises.utimes; let once = 0; fs.promises.utimes = async (...x) => { await ut(...x); if (!once++) fs.writeFileSync(b, 'EDIT'); }; let o; try { o = await holdOne(P, 'job'); } finally { fs.promises.utimes = ut; } ok(fs.readFileSync(b, 'utf8') === 'EDIT' || texts(P.held).includes('EDIT'), 'an edit made during the copy is not lost: ' + o.did[0].text); });
await review('6b', async (P) => { const dl = P.pc.downloads[0], f = put(path.join(dl, 'a.zip'), 'BBBB'); drives(P); const j = createJettison({ data: P.data, pc: P.pc, now: () => Date.now() + DAY / 20, crash: () => {} }), s = await j.scan(), rn = fs.promises.rename; fs.promises.rename = async (a, b) => { if (a === f && path.basename(b).startsWith('.jettison-')) fs.writeFileSync(f, 'EDIT'); return rn(a, b); }; const o = await j.clean({ scan: s.id, items: [id(s, 'a.zip')] }); ok(!o.did[0].ok && fs.readFileSync(f, 'utf8') === 'EDIT' && !(await j.held()).length, 'nor one made in the last moment before the original goes'); });
await review('7', async (P) => { for (const d of [['CocCoc', 'Browser', 'User Data', 'Default'], ['AVG', 'Browser', 'User Data', 'Default'], ['ms-playwright', 'mcp-chrome-1', 'Default']]) electron(path.join(P.local, ...d)); const s = await P.j.scan(); ok(!s.items.some((i) => i.id.startsWith('app-')), 'browsers it has never heard of are left out too'); });
await review('9', async (P) => { electron(path.join(P.roaming, '微信')); electron(path.join(P.roaming, '钉钉')); P.running.add('钉钉.exe'); const s = await P.j.scan(), a = s.items.filter((i) => i.id.startsWith('app-')); ok(a.length === 2 && a.filter((i) => i.busy).length === 1, 'apps with names in other alphabets stay apart'); });
await review('11', async (P) => { const keep = ['memories_1.sqlite', 'sessions.json', 'state_5.sqlite', 'threads.db'].map((f, i) => put(path.join(P.home, '.codex', 'tmp', 'x' + i, f))); await P.j.clean({ scan: (await P.j.scan()).id, items: ['codex-temp'] }).catch(() => {}); ok(keep.every(has), 'chat and memory databases with other names are recognised in a cache'); });
await review('12', async (P) => { put(path.join(P.local, 'pip', 'cache', 'a')); const f = put(path.join(P.pc.downloads[0], 'a.zip'), 'ORIGINAL'), s = await P.j.scan(), r = fs.renameSync; fs.renameSync = (a, b) => { if (/held(-2)?\.json$/.test(String(b)) && JSON.parse(fs.readFileSync(a)).parts[0]?.state === 'done') throw Object.assign(new Error('EPERM'), { code: 'EPERM' }); return r(a, b); }; let o; try { o = await P.j.clean({ scan: s.id, items: ['pip', id(s, 'a.zip')] }); } finally { fs.renameSync = r; } await P.j.scan(); ok(o.did[0].ok && P.j.last()?.did.length === 2 && !has(f) && (await P.j.held())[0]?.name === 'a.zip', 'when a record can\'t be saved, the result is still reported and the file is still found'); });
await review('13', async (P) => { const dl = P.pc.downloads[0], c = electron(path.join(P.roaming, 'Code')); put(path.join(dl, 'job', 'a.txt')); const s = await P.j.scan(); fs.symlinkSync(P.pc.windir, path.join(dl, 'job', 'l'), 'junction'); for (const x of ['Cache', 'Code Cache', 'GPUCache']) put(path.join(c, x, 'Preferences')); const o = await P.j.clean({ scan: s.id, items: [id(s, 'job'), 'app-code'] }); ok(o.did.every((d) => !d.ok && /Left alone/.test(d.text)), 'what is left alone is called that, not "already gone"'); });
await review('16', async (P) => { put(path.join(P.pc.downloads[0], 'a.zip')); await holdOne(P); P.pc.hold = path.join(P.root, 'e', 'other'); const h = await P.j.held(); ok(h.length === 1 && (await P.j.restore(h[0].id)).did[0].ok, 'after another holding folder is chosen, older holds can still be restored'); });
if (WIN) {
  await review('3', async (P) => { const dl = P.pc.downloads[0]; put(path.join(dl, 'job', 'a.txt'), 'ORIGINAL'); await holdOne(P, 'job'); let fd; const j = createJettison({ data: P.data, pc: P.pc, now: () => Date.now() + DAY / 20, crash: (x) => { if (x === 'half') fd = fs.openSync(path.join(dl, fs.readdirSync(dl).find((n) => n.startsWith('.jettison-')), 'a.txt'), 'r'); } }); const r = await j.restore((await j.held())[0].id); fs.closeSync(fd); ok(!r.did[0].ok, 'a restore blocked by an open file says so'); P.j = P.make(); await P.j.scan(); ok(fs.readdirSync(dl).length === 0 && (await P.j.held()).length === 1 && (await P.j.restore((await P.j.held())[0].id)).did[0].ok && texts(dl).join() === 'ORIGINAL', 'and the next run brings it back in order'); });
  await review('8', async (P) => { const d = electron(path.join(P.roaming, 'Some App')), s = await P.j.scan(), fd = fs.openSync(path.join(d, 'GPUCache', 'data_0'), 'r'), was = JSON.stringify(all(d)), o = await P.j.clean({ scan: s.id, items: ['app-some-app'] }); fs.closeSync(fd); ok(!o.did[0].ok && JSON.stringify(all(d)) === was, 'an app under another program name with one open cache keeps all of its caches'); });
  const lock = async (f) => { const h = spawn('powershell.exe', ['-NoProfile', '-Command', '$f=[IO.File]::Open($env:JT_FILE,"Open","Read","Read"); Write-Output ready; Start-Sleep 30'], { env: { ...process.env, JT_FILE: f }, stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true }); await new Promise((r) => h.stdout.once('data', r)); return () => new Promise((r) => { h.on('exit', r); h.kill(); }); };
  await review('14', async (P) => { const dl = P.pc.downloads[0]; drives(P); put(path.join(dl, 'a.zip'), 'ORIGINAL'); await holdOne(P); const h = (await P.j.held())[0], un = await lock(path.join(P.held, h.id, '1', 'a.zip')); const r = await P.j.restore(h.id); ok(r.did[0].ok && r.left === 0 && !(await P.j.held()).length && texts(dl).join() === 'ORIGINAL', 'a restored file counts as restored, also while its old copy is locked'); await un(); await P.j.scan(); ok(!texts(P.held).length, 'and that copy goes at the next run'); });
  await review('15', async (P) => { put(path.join(P.pc.downloads[0], 'a.zip')); await holdOne(P); const h = (await P.j.held())[0], un = await lock(path.join(P.held, h.id, '1', 'a.zip')); P.later(8); await P.j.scan(); ok((await P.j.held()).length === 1, 'an expired hold that is locked stays in the list'); await un(); await P.j.scan(); ok(!(await P.j.held()).length && !fs.readdirSync(P.held).length, 'and goes when it is free'); });
}

// ---------- 12. second round of the review: things open or edited at the wrong moment ----------
const odd = (P) => fs.readdirSync(P.pc.downloads[0]).filter((n) => n.startsWith('.jettison-'));
const hook = (P, f) => createJettison({ data: P.data, pc: P.pc, now: () => Date.now() + DAY / 20, crash: f }), stop = (x) => (y) => { if (x === y) throw new Error('CUT'); };
/** Another drive, and an edit that lands between the last check and the rename. */
const lateEdit = (P, after) => { drives(P); const rn = fs.promises.rename, job = path.join(P.pc.downloads[0], 'job'); fs.promises.rename = async (a, b) => { if (a !== job || !/\.jettison-/.test(b)) return rn(a, b); fs.writeFileSync(path.join(a, 'a.txt'), 'EDITED'); await rn(a, b); await after?.(b); }; };
const job = (P) => { put(path.join(P.pc.downloads[0], 'job', 'a.txt'), 'ORIGINAL'); return P.pc.downloads[0]; };
if (WIN) await review('2.1', async (P) => { const dl = job(P); await holdOne(P, 'job'); let fd; const j = hook(P, (x) => { if (x === 'half' && !fd) fd = fs.openSync(path.join(dl, odd(P)[0], 'a.txt'), 'r'); }), h = (await j.held())[0].id; const r = [await j.restore(h), await j.restore(h)]; fs.closeSync(fd); await P.j.scan(); ok(r.every((x) => !x.did[0].ok) && !odd(P).length && (await P.j.held()).length === 1 && texts(P.held).includes('ORIGINAL'), 'Restore clicked twice while a file is open loses nothing'); });
await review('2.2', async (P) => { const dl = job(P), rs = fs.renameSync, s = await P.j.scan(); lateEdit(P, () => { fs.renameSync = () => { throw new Error('dead'); }; fs.promises.rename = fs.promises.link = async () => { throw Object.assign(new Error('dead'), { cut: true }); }; }); const ln = fs.promises.link; try { await P.j.clean({ scan: s.id, items: [id(s, 'job')] }).catch(() => {}); } finally { fs.renameSync = rs; fs.promises.link = ln; fs.promises.rename = rename0; } const cut = odd(P).length; P.j = P.make(); await P.j.scan(); ok(cut === 1 && !odd(P).length && texts(dl).join() === 'EDITED', 'power cut right after a last-moment edit: the edit is back'); });
if (WIN) await review('2.3a', async (P) => { const dl = job(P), s = await P.j.scan(); let fd; lateEdit(P, (b) => { fd = fs.openSync(path.join(b, 'a.txt'), 'r'); }); const o = await P.j.clean({ scan: s.id, items: [id(s, 'job')] }); fs.closeSync(fd); fs.promises.rename = rename0; ok(/newer version/.test(o.did[0].text) && texts(P.held).includes('ORIGINAL'), 'an edited file that is open is named in the result, and the older copy is held'); await P.j.scan(); ok(!odd(P).length && texts(dl).join() === 'EDITED', 'and the next run puts it back'); });
await review('2.3b', async (P) => { const dl = job(P), s = await P.j.scan(); lateEdit(P, () => put(path.join(dl, 'job', 'new.txt'), 'NEW')); const o = await P.j.clean({ scan: s.id, items: [id(s, 'job')] }); fs.promises.rename = rename0; await P.j.scan(); ok(!o.did[0].ok && !odd(P).length && texts(dl).sort().join() === 'EDITED,NEW', 'if its name is taken by then, it comes back next to the new one'); });
await review('2.3c', async (P) => { const dl = P.pc.downloads[0], f = put(path.join(dl, 'a.zip'), 'ORIGINAL'), s = await P.j.scan(); drives(P); const rn = fs.promises.rename, un = fs.promises.unlink; fs.promises.rename = async (a, b) => { if (a === f && /\.jettison-/.test(b)) fs.writeFileSync(f, 'EDITED'); return rn(a, b); }; fs.promises.unlink = async () => { throw new Error('open'); }; try { await P.j.clean({ scan: s.id, items: [id(s, 'a.zip')] }); } finally { fs.promises.unlink = un; fs.promises.rename = rename0; } await P.j.scan(); ok(!odd(P).length && texts(dl).join() === 'EDITED', 'and leaves no second name of it behind'); });
await review('2.4', async (P) => { const dl = P.pc.downloads[0], real = path.join(P.root, 'e', 'dl'); put(path.join(dl, 'a.zip'), 'ORIGINAL'); await holdOne(P); await hook(P, stop('half')).restore((await P.j.held())[0].id).catch(() => {}); fs.renameSync(dl, real); fs.symlinkSync(real, dl, 'junction'); await P.j.scan(); const h = await P.j.held(); (WIN ? fs.rmdirSync : fs.unlinkSync)(dl); fs.renameSync(real, dl); await P.j.scan(); ok(h.length === 1 && !odd(P).length && (await P.j.restore(h[0].id)).did[0].ok && texts(dl).join() === 'ORIGINAL', 'a cut-off restore whose folder is out of reach is not forgotten'); });
await review('2.5', async (P) => { put(path.join(P.pc.downloads[0], 'a.zip')); await holdOne(P); const h = (await P.j.held())[0].id; await hook(P, stop('half')).restore(h).catch(() => {}); const r = await P.j.discard(h); ok(r.left === 0 && !odd(P).length && !(await P.j.held()).length, 'letting go of a hold with a cut-off restore leaves nothing behind'); });
await review('2.6', async (P) => { const dl = P.pc.downloads[0]; put(path.join(dl, 'a.zip'), 'ORIGINAL'); await holdOne(P); const f = fs.promises, un = f.unlink, rm = f.rm; f.unlink = async () => { throw new Error('open'); }; f.rm = async (p, o) => { if (path.basename(p).startsWith('.jettison-')) throw new Error('open'); return rm(p, o); }; let r; try { r = await P.j.restore((await P.j.held())[0].id); } finally { f.unlink = un; f.rm = rm; } await P.j.scan(); ok(r.did[0].ok && !odd(P).length && texts(dl).join() === 'ORIGINAL', 'a second name that could not go at once goes at the next run'); });
await review('2.7', async (P) => { let r, asked = 0; const j = createJettison({ data: P.data, pc: { ...P.pc, get hold() { try { if (!asked++) r = j.held(); } catch (e) { r = e; } return P.held; } } }); await j.scan(); ok(Array.isArray(await r), 'the list of held things can be asked for while the first scan starts'); });
await review('2.9', async (P) => { const dl = P.pc.downloads[0], rm = fs.promises.rm; job(P); put(path.join(dl, 'job', 'b.txt'), 'OTHER'); drives(P); const s = await P.j.scan(); fs.promises.rm = async (p, o) => { if (!path.basename(p).startsWith('.jettison-')) return rm(p, o); fs.rmSync(path.join(p, 'a.txt')); throw Object.assign(new Error('CUT'), { cut: true }); }; try { await P.j.clean({ scan: s.id, items: [id(s, 'job')] }).catch(() => {}); } finally { fs.promises.rm = rm; } fs.promises.rename = rename0; P.j = P.make(); await P.j.scan(); ok(!fs.readdirSync(dl).length && texts(P.held).includes('ORIGINAL') && texts(P.held).includes('OTHER'), 'an original cut off while it was being deleted does not come back in pieces'); });
if (!WIN) await no(() => createJettison({ data: path.join(T, 'x') }).scan(), /Windows only/, 'on macOS and Linux it says that it is not ready there');
