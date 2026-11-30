import { createReadStream, readdirSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';

const looksLikeWindows = (p) => /^[a-zA-Z]:[\\/]/.test(p) || p.startsWith('\\\\');

function normalise(p) {
  const win = looksLikeWindows(p);
  let out = (win ? path.win32 : path).resolve(p).replace(/\\/g, '/');
  if (win) out = out.toLowerCase();
  return out.length > 1 ? out.replace(/\/+$/, '') : out;
}

/** true, если child совпадает с parent или лежит внутри него. Windows-пути сравниваются без учёта регистра. */
export function isInside(child, parent) {
  const c = normalise(child);
  const p = normalise(parent);
  if (c === p) return true;
  return c.startsWith(p.endsWith('/') ? p : `${p}/`);
}

/** Каталоги, где агенты хранят историю. */
export function agentDirs(homeDir = homedir()) {
  return {
    claude: path.join(process.env.CLAUDE_CONFIG_DIR ?? path.join(homeDir, '.claude'), 'projects'),
    codex: path.join(homeDir, '.codex', 'sessions'),
  };
}

function walk(dir, out = []) {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full, out);
    else if (entry.isFile() && entry.name.endsWith('.jsonl')) out.push(full);
  }
  return out;
}

/**
 * Читает файл построчно и ищет cwd внутри roots. Возвращает null, если ни одна строка не подошла,
 * иначе { first } — первая найденная cwd (чтобы понять, начата ли сессия вне проекта).
 */
const MAX_LINE = 8 * 1024 * 1024;

/** Построчное чтение потока; строка длиннее MAX_LINE пропускается целиком, память остаётся ограниченной. */
async function* readLines(stream) {
  const decoder = new StringDecoder('utf8');
  let buf = '';
  let skipping = false;
  for await (const chunk of stream) {
    const text = decoder.write(chunk);
    let start = 0;
    for (;;) {
      const nl = text.indexOf('\n', start);
      if (nl === -1) {
        if (!skipping) {
          buf += text.slice(start);
          if (buf.length > MAX_LINE) {
            buf = '';
            skipping = true;
          }
        }
        break;
      }
      if (skipping) skipping = false;
      else {
        const lineText = buf + text.slice(start, nl);
        if (lineText.length <= MAX_LINE) yield lineText.endsWith('\r') ? lineText.slice(0, -1) : lineText;
      }
      buf = '';
      start = nl + 1;
    }
  }
  if (!skipping) {
    buf += decoder.end();
    if (buf && buf.length <= MAX_LINE) yield buf.endsWith('\r') ? buf.slice(0, -1) : buf;
  }
}

/** Допуск на разницу часов и порядок записи файлов. */
const SINCE_SLACK_MS = 60_000;

/** Время клонирования: .git/description создаётся при клонировании и дальше не меняется. 0 — не фильтровать. */
function cloneTime(root) {
  try {
    return statSync(path.join(root, '.git', 'description')).mtimeMs;
  } catch {
    return 0;
  }
}

/** Содержит ли файл хоть одну из подстрок; читает сырые байты, без разбора на строки. */
async function fileContains(file, needles) {
  const bufs = needles.map((n) => Buffer.from(n));
  const keep = Math.max(...bufs.map((b) => b.length)) - 1;
  const stream = createReadStream(file);
  let tail = Buffer.alloc(0);
  try {
    for await (const chunk of stream) {
      const data = tail.length ? Buffer.concat([tail, chunk]) : chunk;
      if (bufs.some((b) => data.indexOf(b) !== -1)) return true;
      tail = Buffer.from(data.subarray(Math.max(0, data.length - keep)));
    }
  } catch {
    return false;
  } finally {
    stream.destroy();
  }
  return false;
}

/** Сырой фильтр безопасен только для ASCII-путей POSIX: иначе запись может отличаться регистром или экранированием. */
const rawFilterApplies = (roots) => roots.every((r) => /^[\x20-\x7e]+$/.test(r) && !/^[a-zA-Z]:/.test(r) && !r.includes('\\'));

async function scanSession(file, roots) {
  const stream = createReadStream(file);
  let first = null;
  try {
    for await (const text of readLines(stream)) {
      if (!text.includes('"cwd"')) continue;
      let obj;
      try {
        obj = JSON.parse(text);
      } catch {
        continue;
      }
      for (const cwd of [obj?.cwd, obj?.payload?.cwd]) {
        if (typeof cwd !== 'string' || !cwd) continue;
        if (first === null) first = cwd;
        if (roots.some((r) => isInside(cwd, r))) return { first };
      }
    }
  } catch {
    return null;
  } finally {
    stream.destroy();
  }
  return null;
}

/**
 * Файлы истории Claude Code и Codex, относящиеся к папке root, с признаком «начата вне проекта».
 * Результат отсортирован по пути: [{ file, startedIn }], startedIn — первая cwd, если она вне проекта, иначе null.
 */
export async function findAgentSessionsDetailed({ root, homeDir = homedir(), since }) {
  const roots = [root];
  try {
    const real = realpathSync(root);
    if (real !== root) roots.push(real);
  } catch {
    // папки нет — сравниваем только как есть
  }
  const minMtime = (since ?? cloneTime(root) - SINCE_SLACK_MS);
  const needles = rawFilterApplies(roots) ? roots.map((r) => JSON.stringify(r).slice(1, -1)) : null;
  const dirs = agentDirs(homeDir);
  const found = new Map();
  for (const dir of [dirs.claude, dirs.codex]) {
    for (const file of walk(dir)) {
      try {
        if (statSync(file).mtimeMs < minMtime) continue;
      } catch {
        continue;
      }
      if (needles && !(await fileContains(file, needles))) continue;
      const hit = await scanSession(file, roots);
      if (!hit) continue;
      const outside = !roots.some((r) => isInside(hit.first, r));
      found.set(file, outside ? hit.first : null);
    }
  }
  return [...found].map(([file, startedIn]) => ({ file, startedIn })).sort((a, b) => (a.file < b.file ? -1 : a.file > b.file ? 1 : 0));
}

/** Файлы истории Claude Code и Codex, относящиеся к папке root. Абсолютные пути, отсортированные. */
export async function findAgentSessions(options) {
  return (await findAgentSessionsDetailed(options)).map((s) => s.file);
}
