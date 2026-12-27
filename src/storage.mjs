// Storage page: what fills the system drive, which leftovers need a decision, and cleaning on click.
// The work is done by a storage engine of the user's own, named in <data>/storage.json: { "command": ["python", "-I", "engine.py"] }.
// Without that file the page stays hidden. The engine gets a verb as its argument and the choice as JSON on stdin,
// and answers with one JSON object per line: { t: "say", text } | { t: "part", key, data } | { t: "error", text }.
// Nothing runs by itself: every scan and every clean starts with a click.
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { spawn } from 'node:child_process';
import { DATA_DIR } from './config.mjs';

const FILE = () => path.join(DATA_DIR, 'storage.json');
const VERBS = ['check', 'apply', 'clear', 'move', 'ask'];
const state = { op: null, error: null, parts: {} };
let onChange = () => {};
export const onStorageChange = (fn) => { onChange = fn; };
export const storageBusy = () => !!state.op;

function command() {
  if (!fs.existsSync(FILE())) return null;
  let j; try { j = JSON.parse(fs.readFileSync(FILE(), 'utf8').replace(/^\uFEFF/, '')); } catch (e) { throw new Error('storage.json is not valid JSON: ' + e.message); }
  if (!Array.isArray(j.command) || !j.command.length) throw new Error('storage.json needs a "command" list');
  return j.command.map(String);
}
const view = () => ({ enabled: true, op: state.op, error: state.error, ...state.parts });

function run(verb, input, tell) {
  return new Promise((resolve) => {
    const [cmd, ...args] = command();
    let error = null, stderr = '';
    const child = spawn(cmd, [...args, verb], { cwd: path.dirname(FILE()), windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    child.on('error', (e) => resolve('The storage engine did not start: ' + e.message));
    child.stdin.on('error', () => {});
    child.stdin.end(JSON.stringify(input || {}));
    child.stderr.on('data', (d) => { stderr = (stderr + d).slice(-2000); });
    readline.createInterface({ input: child.stdout }).on('line', (l) => {
      let m; try { m = JSON.parse(l); } catch { return; }
      if (m.t === 'part') state.parts[m.key] = m.data;
      else if (m.t === 'say' && state.op) state.op.text = m.text;
      else if (m.t === 'error') error = m.text;
      if (tell) onChange(view());
    });
    child.on('close', (code) => resolve(error || (code ? 'The storage engine stopped: ' + (stderr.trim().split('\n').pop() || 'exit code ' + code) : null)));
  });
}

/** What the page shows: free space now and the last results. It never scans. */
export async function storageStatus() {
  if (!command()) return { enabled: false };
  if (!state.op) { const e = await run('status'); if (e && !state.op) state.error = e; }
  return view();
}

/** Start one action. Returns { done }: a promise for tests and for callers that wait. Progress goes through onStorageChange. */
export function storageAction(verb, input) {
  const fail = (code, m) => { throw Object.assign(new Error(m), { code }); };
  if (![...VERBS, 'open'].includes(verb) || !command()) fail(404, 'no such storage action');
  if (verb === 'open') return { done: run(verb, input).then((error) => ({ ...view(), error })) };   // only shows a folder: may happen during a check
  if (state.op) fail(409, 'Storage is busy: ' + state.op.text);
  state.error = null; state.op = { verb, id: input?.id || null, text: 'Starting', since: Date.now() }; onChange(view());
  const done = run(verb, input, true).then((e) => { state.error = e; state.op = null; onChange(view()); return view(); });
  return { done };
}
