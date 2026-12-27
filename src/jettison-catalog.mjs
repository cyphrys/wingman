// Jettison, part 1: what may be listed, and the locks. This file never writes or deletes anything.
//
// The list is fixed: known places only, never "whatever is big". Three kinds:
//   cache  rebuilds itself                -> deleted after the user's yes
//   files  cannot be rebuilt              -> held for some days after the user's yes, with Restore
//   info   only shown (Windows' business) -> never touched
// The locks come before the list: a path that is locked is refused even when an entry asks for it.
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';

const DAY = 864e5;
const low = (p) => path.resolve(p).toLowerCase();
/** p is dir itself, or lies inside it */
export const within = (p, dir) => { const a = low(p), b = low(dir); return a === b || a.startsWith(b.endsWith(path.sep) ? b : b + path.sep); };
const list = async (d) => { try { return await fsp.readdir(d, { withFileTypes: true }); } catch { return []; } };
const isDir = async (p) => { try { return (await fsp.lstat(p)).isDirectory(); } catch { return false; } };

// ---------- locks ----------
/** Chromium's rebuildable folders. Everything else in an app's data folder (chats, sign-ins, settings) stays out of reach. */
export const PAGE_CACHES = ['Cache', 'Code Cache', 'GPUCache', 'DawnCache', 'DawnGraphiteCache', 'DawnWebGPUCache', 'GrShaderCache', 'ShaderCache', 'GPUPersistentCache'];
const PAGE_CACHE = new Set(PAGE_CACHES.map((x) => x.toLowerCase()));
/** Names that mean chats, memory, sign-ins or settings. Found inside an app's cache, that cache is left alone as a whole. */
const PRECIOUS = /^((indexeddb|local storage|session storage|webstorage|file system|local state|preferences|secure preferences|archived_sessions|session_index|cookies|login data|web data|sessions?|chats?|conversations?|projects|memor(y|ies)|history|threads?|auth|credentials|secrets?|tokens?)([-_. ].*)?|\.credentials.*|.*-sessions|.*\.(sqlite3?|db)([-.]\w+)?)$/i;
export const precious = (name) => PRECIOUS.test(name);

/** Folders of AI apps, keys and Wingman itself. Closed, except the caches named in lockedBy(). */
function lockedRoots(c) {
  const h = (...a) => path.join(c.home, ...a), l = (...a) => path.join(c.local, ...a), r = (...a) => path.join(c.roaming, ...a);
  return [
    h('.claude'), h('.claude.json'), h('.codex'), h('.hermes'), h('.agents'), h('.gemini'), h('.copilot'), h('.cursor'), h('.ssh'), h('.gnupg'), h('.wingman'), c.data, c.hold,
    r('Claude'), r('Claude Code'), r('Claude-NativeHost'), l('Claude'), l('Claude-3p'), l('Claude-Data'), l('AnthropicClaude'), l('claude-cli-nodejs'),
    r('Codex'), r('ChatGPT'), r('com.openai.chat'), l('OpenAI'), r('Hermes'), l('hermes'), l('Nous Research'), path.join(c.temp, 'claude'),
  ].filter(Boolean);
}
/** Store apps keep everything under Packages\<name>: the same lock, by name. */
const LOCKED_PACKAGE = /^(claude_|openai\.)/i;

/** Why this path may not be touched, or null. */
export function lockedBy(p, c) {
  const a = low(p), pk = low(path.join(c.local, 'Packages')) + path.sep;
  if (a + path.sep === pk || within(c.home, p) || within(c.local, p) || within(c.roaming, p) || within(c.temp, p) || within(c.windir, p) || within(c.programData, p)) return 'a main folder of Windows or the user';
  const roots = lockedRoots(c), over = roots.find((r) => within(r, p) && low(r) !== a);
  if (over) return 'it contains ' + path.basename(over);
  let root = roots.find((r) => within(p, r));
  if (!root && a.startsWith(pk)) { const name = a.slice(pk.length).split(path.sep)[0]; if (LOCKED_PACKAGE.test(name)) root = path.join(c.local, 'Packages', name); }
  if (!root) return null;
  if (low(root) === low(c.data) || (c.hold && low(root) === low(c.hold))) return "Wingman's own data";
  const inner = path.relative(low(root), a).split(path.sep), codex = low(root) === low(path.join(c.home, '.codex'));
  if (codex && inner.length > 1 && ['.tmp', 'cache', 'tmp'].includes(inner[0]) && !inner.some(precious)) return null;    // what Codex downloads again
  // a page cache itself, with nothing precious on the way to it ("Partitions\x\Cache" is fine)
  const app = low(root) !== low(path.join(c.home, '.claude')) && !codex && !low(root).startsWith(low(path.join(c.home, '.ssh')));
  if (app && PAGE_CACHE.has(inner.at(-1)) && !inner.slice(0, -1).some((x) => precious(x) || PAGE_CACHE.has(x))) return null;
  return 'chats, sessions, memory, sign-ins or settings';
}

/** A junction or symlink on the way means the content lives somewhere else: never follow it. */
export function linkOnTheWay(p) {
  const abs = path.resolve(p), root = path.parse(abs).root; let at = root;
  for (const part of path.relative(root, abs).split(path.sep).filter(Boolean)) {
    at = path.join(at, part);
    let s; try { s = fs.lstatSync(at); } catch (e) { return e.code === 'ENOENT' ? null : at; }
    if (s.isSymbolicLink()) return at;
  }
  return null;
}

// ---------- the list ----------
// Browsers: the user keeps them out completely.
const BROWSERS = /^(google|microsoft|mozilla|firefox|yandex.*|brave.*|opera.*|vivaldi|chromium|arc|the ?browser ?company.*|tor.*|librewolf|waterfox|zen|floorp|epic privacy.*|duckduckgo|comet|perplexity|naver|cent ?browser|slimjet|maxthon.*|adspower.*|multilogin|gologin|dolphin.*|incogniton|octo ?browser|thorium|ungoogled.*|helium)$/i;
const AI_APPS = [[/claude/i, 'claude', 'Claude app', ['claude.exe']], [/codex|chatgpt|openai/i, 'codex', 'ChatGPT and Codex app', ['chatgpt.exe', 'codex.exe']], [/hermes/i, 'hermes', 'Hermes app', ['hermes.exe']]];

/** Finds the page caches of desktop apps (Electron, WebView2) by their shape. Links are not followed. */
async function pageCaches(c) {
  const apps = new Map();
  const add = (app, dir, names) => { const a = apps.get(app.toLowerCase()) || { app, parts: [] }; a.parts.push(...names.map((n) => path.join(dir, n))); apps.set(app.toLowerCase(), a); };
  const look = async (app, dir, depth) => {
    const kids = (await list(dir)).filter((e) => e.isDirectory() && !e.isSymbolicLink()), names = new Map(kids.map((e) => [e.name.toLowerCase(), e.name]));
    const has = names.has('cache') && await isDir(path.join(dir, names.get('cache'), 'Cache_Data')), code = names.has('code cache') && await isDir(path.join(dir, names.get('code cache'), 'js'));
    if (has || code) {
      if (fs.existsSync(path.join(dir, 'Bookmarks')) || (/[\\/]user data([\\/]|$)/i.test(dir) && !/[\\/]ebwebview([\\/]|$)/i.test(dir))) return;      // a browser profile
      const vs = names.has('cachedextensionvsixs') && names.has('cacheddata') ? ['CachedData', 'CachedExtensionVSIXs'] : [];
      add(app, dir, [...PAGE_CACHES.filter((n) => names.has(n.toLowerCase()) && (n !== 'Cache' || has)), ...vs].map((n) => names.get(n.toLowerCase())));
    }
    if (depth > 0) await Promise.all(kids.filter((e) => !PAGE_CACHE.has(e.name.toLowerCase()) && !/^(node_modules|blob_storage|indexeddb|local storage|service worker|\.git|resources)$/i.test(e.name)).map((e) => look(app, path.join(dir, e.name), depth - 1)));
  };
  const jobs = [];
  for (const base of [c.roaming, c.local]) for (const e of await list(base)) if (e.isDirectory() && !e.isSymbolicLink() && !BROWSERS.test(e.name) && !/^(packages|temp|programs|package cache|android|ms-playwright.*)$/i.test(e.name)) jobs.push(look(e.name, path.join(base, e.name), 4));
  for (const e of await list(path.join(c.local, 'Packages'))) if (e.isDirectory() && !e.isSymbolicLink() && (LOCKED_PACKAGE.test(e.name) || /whatsapp/i.test(e.name))) {
    const app = /whatsapp/i.test(e.name) ? 'WhatsApp' : e.name, at = path.join(c.local, 'Packages', e.name);
    for (const d of ['Roaming', 'Local']) for (const x of await list(path.join(at, 'LocalCache', d))) if (x.isDirectory() && !x.isSymbolicLink() && !BROWSERS.test(x.name)) jobs.push(look(LOCKED_PACKAGE.test(e.name) && !AI_APPS.some(([re]) => re.test(x.name)) ? x.name : app, path.join(at, 'LocalCache', d, x.name), 3));
    jobs.push(look(app, path.join(at, 'LocalState'), 3));
  }
  await Promise.all(jobs);
  const out = new Map();
  for (const { app, parts } of apps.values()) {
    const ai = AI_APPS.find(([re]) => re.test(app)), odd = /[^a-z0-9 ._-]/i.test(app) ? '-' + createHash('sha256').update(app.toLowerCase()).digest('hex').slice(0, 8) : '';      // names in other alphabets stay apart
    const id = ai ? 'ai-' + ai[1] : 'app-' + app.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') + odd, exe = ai ? ai[3] : [app.toLowerCase() + '.exe', ...(app === 'WhatsApp' ? ['whatsapp.root.exe'] : [])];
    const had = out.get(id); if (had) { had.parts.push(...parts); had.programs = [...new Set([...had.programs, ...exe])]; continue; }
    out.set(id, { id, group: ai ? 'ai' : 'app', kind: 'cache', name: ai ? ai[2] : app, note: 'Page cache. The first start afterwards is a little slower.' + (ai ? ' Chats, sign-in and settings stay.' : ''), parts, whole: true, strict: true, programs: exe });
  }
  return [...out.values()];
}

const globDir = async (dir, re) => (await list(dir)).filter((e) => re.test(e.name) && !e.isSymbolicLink()).map((e) => path.join(dir, e.name));

/** Every entry for this PC. parts: folders to empty, or (whole) things to remove as one. */
export async function entries(c) {
  const h = (...a) => path.join(c.home, ...a), l = (...a) => path.join(c.local, ...a), r = (...a) => path.join(c.roaming, ...a), again = 'Downloaded again when needed.';
  const cache = (group, id, name, note, parts, programs = [], more = {}) => ({ id, group, kind: 'cache', name, note, parts, programs, ...more });
  const tg = (await globDir(r('Telegram Desktop', 'tdata'), /^user_data(#\d+)?$/i)).flatMap((d) => [path.join(d, 'cache'), path.join(d, 'media_cache')]);
  const files = (group, id, name, note, parts, more = {}) => ({ id, group, kind: 'files', name, note, parts, programs: [], ...more });
  const out = [
    ...await pageCaches(c),
    cache('ai', 'codex-temp', 'Codex downloads', 'Codex, its chats and its sign-in stay.', [h('.codex', '.tmp'), h('.codex', 'cache'), h('.codex', 'tmp')], ['codex.exe', 'chatgpt.exe'], { strict: true, skip: /\.lock$/i }),
    cache('ai', 'codex-old', 'Old Codex runtimes', 'Left behind by Codex updates.', await globDir(h('.cache', 'codex-runtimes'), /\.previous-/), ['codex.exe'], { whole: true }),
    cache('ai', 'ocr', 'Text-reading models (EasyOCR)', 'Downloaded again the first time a job reads text in a picture.', [h('.EasyOCR')], [], { costs: true }),
    cache('build', 'gradle', 'Android builds (Gradle)', 'The next Android build downloads it again and takes longer.', [h('.gradle', 'caches'), h('.gradle', 'daemon'), h('.gradle', '.tmp')], ['java.exe', 'studio64.exe'], { costs: true }),
    cache('build', 'nuget', '.NET packages (NuGet)', 'Downloaded again at the next Windows app build.', [h('.nuget', 'packages'), l('NuGet', 'v3-cache')], ['dotnet.exe', 'msbuild.exe', 'devenv.exe'], { costs: true }),
    cache('build', 'pip', 'Python downloads (pip)', again, [l('pip', 'cache')], ['pip.exe']),
    cache('build', 'uv', 'Python downloads (uv)', again, [l('uv', 'cache')], ['uv.exe', 'uvx.exe']),
    cache('build', 'npm', 'Website packages (npm, Yarn, pnpm, Bun)', 'Downloaded again at the next website build.', [l('npm-cache'), l('Yarn', 'Cache'), l('pnpm-cache'), h('.bun', 'install', 'cache')], ['npm.exe', 'bun.exe']),
    cache('build', 'electron', 'Desktop app builds (Electron, node-gyp)', 'Downloaded again at the next app build.', [l('electron', 'Cache'), l('electron-builder', 'Cache'), l('node-gyp', 'Cache')]),
    cache('build', 'cargo', 'Rust downloads (Cargo)', again, [h('.cargo', 'registry', 'cache'), h('.cargo', 'registry', 'src')], ['cargo.exe', 'rustc.exe']),
    cache('build', 'deno', 'Deno downloads', again, ['npm', 'deps', 'gen', 'remote'].map((x) => l('deno', x)), ['deno.exe']),
    cache('build', 'yt-dlp', 'Video downloader (yt-dlp)', 'Rebuilt when needed.', [h('.cache', 'yt-dlp')], ['yt-dlp.exe']),
    cache('app', 'telegram', 'Telegram', 'Pictures and videos load again from Telegram. Chats and saved files stay.', tg, ['telegram.exe'], { whole: true }),
    cache('adobe', 'adobe-usage', 'Adobe usage data', 'Adobe makes a small new one.', [r('com.adobe.dunamis')], ['creative cloud.exe', 'photoshop.exe', 'adobe desktop service.exe', 'ccxprocess.exe', 'coresync.exe']),
    cache('adobe', 'adobe-media', 'Adobe media cache', 'Premiere and After Effects build it again for each project you open.', [r('Adobe', 'Common', 'Media Cache Files'), r('Adobe', 'Common', 'Media Cache'), r('Adobe', 'Common', 'Peak Files')], ['adobe premiere pro.exe', 'afterfx.exe', 'adobe media encoder.exe', 'adobe audition.exe']),
    cache('adobe', 'camera-raw', 'Camera Raw cache', 'Previews are built again when you open a photo.', [l('Adobe', 'CameraRaw', 'Cache'), l('Adobe', 'CameraRaw', 'Cache2')], ['photoshop.exe', 'bridge.exe', 'lightroom.exe']),
    files('adobe', 'photoshop-scratch', 'Photoshop scratch left behind', 'Left by a crash. Only while Photoshop is closed.', await globDir(c.temp, /^photoshop temp/i), { programs: ['photoshop.exe'], whole: true, tick: true }),
    files('windows', 'temp', 'Old temporary files', 'Not used for 7 days or more.', [c.temp], { tick: true, olderThan: 7 * DAY, skip: /^(claude|photoshop temp.*)$/i }),
    files('windows', 'crash-dumps', 'Crash reports of apps', 'Only useful to the makers of an app that crashed.', [l('CrashDumps'), l('Microsoft', 'Windows', 'WER', 'ReportArchive'), l('Microsoft', 'Windows', 'WER', 'ReportQueue')], { tick: true }),
    files('windows', 'windows-temp', "Windows' own temporary files", 'Not used for 7 days or more. Needs administrator rights.', [path.join(c.windir, 'Temp')], { admin: true, olderThan: 7 * DAY }),
    files('windows', 'windows-reports', "Windows' own crash reports", 'Needs administrator rights.', [path.join(c.programData, 'Microsoft', 'Windows', 'WER', 'ReportArchive'), path.join(c.programData, 'Microsoft', 'Windows', 'WER', 'ReportQueue')], { admin: true }),
    { id: 'windows-updates', group: 'windows', kind: 'info', name: 'Windows update downloads', note: 'Windows clears these itself: Settings, System, Storage, Temporary files.', parts: [path.join(c.windir, 'SoftwareDistribution', 'Download')] },
    { id: 'package-cache', group: 'windows', kind: 'info', name: 'Installer files Windows keeps', note: 'Programs need them for repair and uninstall.', parts: [path.join(c.programData, 'Package Cache')] },
    { id: 'recycle-bin', group: 'windows', kind: 'info', name: 'Recycle Bin', note: 'Yours to empty.', parts: [path.join(c.drive, '$Recycle.Bin')] },
  ];
  // Downloads: every file is its own row, never ticked in advance
  const seen = new Set(), sub = /^(telegram desktop|whatsapp|discord|slack)$/i;
  const downloads = async (dir) => {
    if (seen.has(low(dir)) || !within(dir, c.drive)) return; seen.add(low(dir));
    for (const e of await list(dir)) {
      const p = path.join(dir, e.name);
      if (e.isSymbolicLink() || /^(desktop\.ini|thumbs\.db|\.ds_store|\.jettison-.*)$/i.test(e.name)) continue;
      if (e.isDirectory() && sub.test(e.name)) { await downloads(p); continue; }
      out.push(files('downloads', 'dl-' + path.relative(c.drive, p).replace(/\\/g, '/'), e.name, dir === c.downloads[0] ? 'In your Downloads folder.' : 'In ' + path.basename(dir) + '.', [p], { whole: true, unfinished: /\.(crdownload|part|partial|download|opdownload|!ut|aria2)$/i.test(e.name) }));
    }
  };
  for (const d of c.downloads) if (!lockedBy(d, c) && !lockedBy(path.join(d, 'x'), c) && !linkOnTheWay(d)) await downloads(d);
  return out;
}
