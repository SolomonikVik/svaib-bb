import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { constants, type Dirent } from 'node:fs';
import { lstat, open, readdir, realpath } from 'node:fs/promises';
import { dirname, join, posix, resolve } from 'node:path';
import { promisify } from 'node:util';
import { currentTasksSchema, currentTaskSourceSchema, taskTextKey, type CurrentTask, type CurrentTasks, type TaskStatus } from './current-tasks';
import type { ViewDocument } from './model';

const activeNames = /^(?:_делаем|[0-9]{2}_active)\.md$/u;
const omit = /^(?:\.|_|node_modules$|vendor$|dist$|build$|fixtures$|tests$|clients-scaffold$|sandbox$|runs?$|experiments$)/iu;
const excludedFolder = /^_?(личное|private|архив|archive|встречи|meetings|входящее|inbox)(?:$|[-_]|\s+\d{4}(?:$|\D))/iu;
const privateFolder = (name: string) => /^(?:личное|private)$/iu.test(excludedFolder.exec(name)?.[1] ?? '');
const excludedSection = /^(?:повестка(?:\s.+)?|agenda(?:\s.+)?|открытые вопросы(?:\s[и,/].+)?|open questions?|(?:выполненные|закрытые|завершенные|отложенные) задачи|выполнено|закрыто|завершено|отложено|история|встречи|meetings|входящее|inbox|(?:служебная\s+)?передача контекста|контекст для (?:агента|следующего разговора)|правила(?: файла)?|инструкци[яи](?: для .+)?|справка|риски|архив(?:\s+\d{4})?|бэклог|backlog|планы)$/iu;
const taskSection = /^(?:задачи|tasks)\s*:?$/iu;
const unassigned = /^(?:не назначен[оаы]?|без ответственного|unassigned)\s*\.?$/iu;
const box = /^(\s*)(?:[-+*]|\d+[.)])\s+\[([ xX])\]\s+(\S.*)$/u;
const nameOfHeading = (s: string) => s.replace(/^[^\p{L}\p{N}\[*_`]+/u, '').replace(/\s+#+\s*$/, '').trim();
const markdownLink = /!?\[([^\]]+)\]\(\s*(?:<([^>\n]+)>|([^\s)]+))(?:\s+"[^"]*")?\s*\)/gu;
const plain = (s: string) => s.replace(markdownLink, '$1')
  .replace(/\*\*([^*]+)\*\*|__([^_]+)__|`([^`]+)`/gu, (_match, a, b, c) => a ?? b ?? c).trim();
const id = (prefix: string, value: unknown) => `${prefix}-${createHash('sha256').update(JSON.stringify(value)).digest('hex').slice(0, 32)}`;

type Person = { name: string; aliases?: string[] };
export type CollectOptions = { root: string; viewer?: string; viewerProfilePath?: string; people?: Person[]; filter?: string;
  grouped?: boolean; deduplicate?: boolean; githubBlobBase?: string; capturedAt?: string; workspaceKey?: string; signal?: AbortSignal; includeLocalReferences?: boolean };
type RecordLine = { line: number; title: string; names: string[]; unresolved: boolean; ownerUnknown: boolean;
  deadline: NonNullable<CurrentTask['deadline']>; status?: TaskStatus };
type SourceContext = { path: string; profiles: ReadonlyMap<string, string> };
type ParseStats = { mirrors: number; mirrorRefs?: Array<{ path: string; target?: string }>; unsupported?: number };
type OwnerLinks = Map<string, string | undefined>;

function knownNames(text: string, aliases: Map<string, Set<string>>, links?: OwnerLinks): { names: string[]; ambiguous?: true } {
  const phrase = taskTextKey(text);
  const lookup = (key: string) => links?.has(key) ? new Set([...(links.get(key) ? [links.get(key)!] : [])]) : aliases.get(key);
  const direct = lookup(phrase);
  if (direct) return direct.size === 1 ? { names: [...direct] } : { names: [], ambiguous: true };
  const joined = phrase.split(/\s*(?:,|\/|\bи\b|\s+и\s+|\s+and\s+)\s*/u);
  if (joined.length > 1) {
    const matches = joined.map(lookup);
    const names = [...new Set(matches.flatMap(found => found?.size === 1 ? [...found] : []))];
    if (matches.some(Boolean)) return { names, ...(matches.some(found => found?.size !== 1) ? { ambiguous: true } : {}) };
  }
  return { names: [] };
}

const stripTaskMeta = (value: string) => value.split(/(?:,\s*|\s+|\s*\(\s*)(?:до\s|[ск]\s+\d{4}-|(?:отдельный\s+)?срок(?=[\s:]|$)|дедлайн(?=[\s:]|$)|статус\s*:|созвон(?=[\s:]|$)|на\s+(?:неделе|планировании))|\s+→\s+/iu)[0].trim();
const clipOwnerClause = (value: string) => stripTaskMeta(value).replace(/[.!?)]+$/u, '').trim();

function taskMetadata(raw: string): Pick<RecordLine, 'deadline' | 'status'> {
  // Do not turn dates in link labels, URLs or code samples into deadlines.
  const text = plain(raw.replace(markdownLink, ' ').replace(/`[^`]*`/gu, ' '));
  const dates = new Set<string>();
  let none = false, unresolved = false;
  const clauses = text.matchAll(/(?:^|[,;(.—–]|\s-\s)\s*(?:(?:отдельный\s+)?срок\s*(?:[:—–]\s*|(?=не\s))|дедлайн\s*:\s*|(?:до|к)\s+(?=\d{4}-|завтра|конц[ау]\s|следующ))/giu);
  for (const match of clauses) {
    const value = text.slice(match.index + match[0].length).trimStart();
    const date = /^(?:(?:до|к)\s+)?(\d{4}-\d{2}-\d{2})(?![\p{L}\p{N}-])/iu.exec(value)?.[1];
    if (/^(?:не\s+(?:назначен|указан|задан|назван|определ[её]н)|без\s+срока)(?=$|[\s,;.!?)])/iu.test(value)) none = true;
    else if (date && /^\d{4}-\d\d-\d\d$/u.test(date) && !date.startsWith('0000-') && isCalendarDate(date)) dates.add(date);
    else unresolved = true;
  }
  const deadline: RecordLine['deadline'] = unresolved || dates.size > 1 || (dates.size === 1 && none)
    ? { kind: 'unresolved' } : dates.size === 1 ? { kind: 'date', date: [...dates][0] } : { kind: 'none' };
  const statusValues: Record<string, TaskStatus> = { 'открыта': 'open', 'открыто': 'open', 'в работе': 'in-progress',
    'ожидает': 'waiting', 'ожидание': 'waiting', 'заблокирована': 'blocked', 'заблокировано': 'blocked' };
  const status = [...text.matchAll(/(?:^|[,;(.—–]|\s-\s)\s*статус\s*:\s*([^,;.!?)—–]+)/giu)]
    .map(match => statusValues[taskTextKey(match[1])]);
  return { deadline, ...(status[0] && status.every(value => value === status[0]) ? { status: status[0] } : {}) };
}

function isCalendarDate(date: string) {
  const value = new Date(date + 'T00:00:00.000Z');
  return Number.isFinite(value.getTime()) && value.toISOString().slice(0, 10) === date;
}

const decodeTarget = (target: string) => {
  try { return decodeURIComponent(target.split(/[?#]/u, 1)[0]); } catch { return undefined; }
};
function relativeTarget(source: string, target?: string) {
  if (!target || /^(?:[./]*:|[/\\]|[a-z][a-z0-9+.-]*:)/iu.test(target) || target.includes('\\')) return undefined;
  const path = posix.normalize(posix.join(posix.dirname(source), target));
  return path === '..' || path.startsWith('../') ? undefined : path;
}
const activeTargets = (heading: string) => [...heading.matchAll(markdownLink)].flatMap(match => {
  const target = decodeTarget(match[2] ?? match[3]);
  return target && (activeNames.test(target.split('/').at(-1)!) || /(?:^|\/)_делаем\/.+\.md$/u.test(target)) ? [target] : [];
});
function preserveOwnerLinks(raw: string, source?: SourceContext) {
  const links: OwnerLinks = new Map();
  const labels = new Map<string, string>();
  const text = plain(raw.replace(markdownLink, (_all, label, angled, direct) => {
    const key = `\uE000${links.size}\uE001`;
    const target = source && relativeTarget(source.path, decodeTarget(angled ?? direct));
    links.set(key, target ? source?.profiles.get(target) : undefined);
    labels.set(key, label);
    return key;
  }));
  return { text, links, labels };
}

export function parseCurrentTaskLines(md: string, aliases = new Map<string, Set<string>>(), stats: ParseStats = { mirrors: 0 }, source?: SourceContext): RecordLine[] {
  const records: RecordLine[] = [];
  const mirrored = /выборка\s+из\s+[^\n]*(?:актив|_делаем|источник)[^\n]*/iu.test(md.split(/^##\s/mu, 1)[0]);
  const numbered = /^(?![ \t]*(?:[-+*]|\d+[.)])\s)[^\n]*(?:задач\p{L}*[^\n]{0,80}нумерованн\p{L}*\s+спис|нумерованн\p{L}*\s+спис\p{L}*[^\n]{0,80}задач)/imu.test(md);
  let fence: string | undefined, comment = false, frontMatter = false, excluded: number | null = null, taskLevel: number | null = null;
  let assigned: ReturnType<typeof preserveOwnerLinks> | undefined, assignedLevel = 0;
  const listAncestors: { indent: number; task: boolean }[] = [];
  for (const [index, raw] of md.replace(/^\uFEFF/u, '').split(/\r?\n/u).entries()) {
    let line = raw;
    if (index === 0 && line.trim() === '---') { frontMatter = true; continue; }
    if (frontMatter) { if (line.trim() === '---') frontMatter = false; continue; }
    const fenceMatch = /^(\s*)(`{3,}|~{3,})(.*)$/u.exec(line);
    if (fenceMatch && !comment && (fence || fenceMatch[1].length <= 3 || listAncestors.some(parent => parent.indent < fenceMatch[1].length))) {
      if (!fence) fence = fenceMatch[2];
      else if (fence[0] === fenceMatch[2][0] && fenceMatch[2].length >= fence.length && !fenceMatch[3].trim()) fence = undefined;
      continue;
    }
    if (fence) continue;
    if (comment) {
      const end = line.indexOf('-->');
      if (end === -1) continue;
      line = line.slice(end + 3); comment = false;
    }
    line = line.replace(/<!--.*?-->/gu, '');
    const start = line.indexOf('<!--');
    if (start !== -1) { comment = true; line = line.slice(0, start); }
    const heading = /^ {0,3}(#{1,6})\s+(.+)$/u.exec(line);
    if (heading) {
      const level = heading[1].length;
      const name = nameOfHeading(heading[2]);
      listAncestors.length = 0;
      if (assigned !== undefined && level <= assignedLevel) assigned = undefined;
      if (excluded !== null && level <= excluded) excluded = null;
      if (taskLevel !== null && level <= taskLevel) taskLevel = null;
      const words = plain(name).toLocaleLowerCase('ru').replace(/ё/gu, 'е').replace(/[:.!]+$/u, '').trim();
      const targets = mirrored ? activeTargets(heading[2]) : [];
      const sourceSection = targets.length > 0;
      if (sourceSection) {
        stats.mirrors++;
        if (source) for (const target of targets) (stats.mirrorRefs ??= []).push({ path: source.path, target: relativeTarget(source.path, target) });
      }
      if (sourceSection || excludedSection.test(words)) excluded ??= level;
      if (taskSection.test(words)) taskLevel = level;
      const headingOwner = preserveOwnerLinks(name, source);
      if (excluded === null && level >= 3 && (unassigned.test(words) || (taskLevel !== null && level === taskLevel + 1) || knownNames(headingOwner.text, aliases, headingOwner.links).names.length > 0)) {
        assigned = headingOwner; assignedLevel = level;
      }
      continue;
    }
    if (excluded !== null) continue;
    const list = /^(\s*)([-+*]|\d+[.)])\s+(\S.*)$/u.exec(line);
    if (!list) { if (/^\S/u.test(line)) listAncestors.length = 0; continue; }
    const indent = list[1].replace(/\t/gu, '    ').length;
    while (listAncestors.length && listAncestors.at(-1)!.indent >= indent) listAncestors.pop();
    if (indent > 3 && !listAncestors.length) continue;
    const item = box.exec(line);
    const nestedTask = listAncestors.some(parent => parent.task);
    const nonCheckboxNumber = !item && taskLevel !== null && /^\d/u.test(list[2]);
    if (nonCheckboxNumber && !numbered && !nestedTask) stats.unsupported = (stats.unsupported ?? 0) + 1;
    const numberedTask = nonCheckboxNumber && numbered;
    listAncestors.push({ indent, task: !!item || numberedTask });
    if (nestedTask || (!numberedTask && item?.[2] !== ' ')) continue;
    const rawTitle = item?.[3] ?? list[3];
    let title = plain(rawTitle);
    if (!title || /^[^\p{L}\p{N}{]*\{[^}]+\}/u.test(title)) continue;
    const { text: ownerInput, links, labels } = preserveOwnerLinks(rawTitle, source);
    const explicit = ownerInput.match(/(?:^|[\s—–;,.(])(?:отв\.\s*:?|ответственн(?:ый|ая|ые)\s*:|owner\s*:)\s*([^;—–\n]+)/iu)?.[1];
    const candidate = explicit === undefined ? undefined : clipOwnerClause(explicit);
    const separators = [...ownerInput.matchAll(/[.!?](?=\s|$)|\s+[-—–]\s+/gu)];
    let names: string[] = [], unresolved = false;
    if (candidate !== undefined && !unassigned.test(candidate)) {
      // A comma can separate two people. Do not turn a partial list into a verified single owner.
      const explicitChoices = [candidate, ...[...candidate.matchAll(/[.!?](?=\s)/gu)].reverse().map(match => candidate.slice(0, match.index).trim())];
      const match = explicitChoices.map(value => knownNames(value, aliases, links)).find(found => found.ambiguous || found.names.length > 0);
      if (match) ({ names, ambiguous: unresolved = false } = match);
      else unresolved = true;
    } else if (candidate === undefined) {
      const suffixes = separators.map((separator, i) => {
        const end = separators[i + 1]?.index ?? ownerInput.length;
        const phrase = ownerInput.slice(separator.index + separator[0].length, end).trimStart();
        return { separator, end, phrase, resolved: knownNames(clipOwnerClause(phrase), aliases, links) };
      });
      const inline = suffixes.reverse().find(({ resolved }) => resolved.ambiguous || resolved.names.length > 0);
      if (inline) {
        ({ names, ambiguous: unresolved = false } = inline.resolved);
        const before = ownerInput.slice(0, inline.separator.index).trimEnd();
        const metadata = inline.phrase.slice(stripTaskMeta(inline.phrase).length);
        title = (before + metadata + ownerInput.slice(inline.end)).replace(/\uE000\d+\uE001/gu, token => labels.get(token) ?? '').trim() || title;
      }
      else if (assigned && !unassigned.test(assigned.text)) {
        const found = knownNames(assigned.text, aliases, assigned.links);
        ({ names, ambiguous: unresolved = false } = found);
        if (!names.length) unresolved = true;
      }
    }
    const ownerUnknown = unresolved || (!names.length && !(candidate !== undefined ? unassigned.test(candidate) : assigned && unassigned.test(assigned.text)));
    records.push({ line: index + 1, title, names, unresolved, ownerUnknown, ...taskMetadata(rawTitle) });
  }
  return records;
}

const MAX_DIRS = 5_000, MAX_FILES = 500, MAX_FILE = 1024 * 1024, MAX_BYTES = 215_000;
const execGit = promisify(execFile);

async function githubLinker(root: string, requested: string | undefined, signal?: AbortSignal) {
  const match = requested?.match(/^https:\/\/github\.com\/([a-z0-9_-]+\/[a-z0-9_.-]+)\/blob\/([\da-f]{40})\/?$/iu);
  if (!match) return undefined;
  const [, repository, revision] = match;
  const git = async (...args: string[]) => (await execGit('git', ['--no-replace-objects', ...args], {
    cwd: root, signal, encoding: 'buffer', maxBuffer: MAX_FILE + 1024, timeout: 5000,
    env: { ...process.env, GIT_NO_LAZY_FETCH: '1', GIT_OPTIONAL_LOCKS: '0' },
  })).stdout;
  try {
    if (await realpath((await git('rev-parse', '--show-toplevel')).toString('utf8').trim()) !== root) return undefined;
    const remotes = (await git('config', '--get-regexp', '^remote\\..+\\.url$')).toString('utf8').split('\n');
    const matches = remotes.flatMap(line => {
      const parsed = /^remote\.([\w.-]+)\.url\s+(?:https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)([\w.-]+\/[\w.-]+)\/?$/iu.exec(line);
      return parsed && parsed[2].replace(/\.git$/iu, '').toLowerCase() === repository.toLowerCase() ? [parsed[1]] : [];
    });
    if (!matches.length || !(await git('for-each-ref', '--contains', revision.toLowerCase(), '--format=%(refname)', ...matches.map(remote => `refs/remotes/${remote}/`))).length) return undefined;
  } catch { signal?.throwIfAborted(); return undefined; }
  return async (path: string, bytes: Buffer) => {
    try {
      if (!(await git('cat-file', 'blob', `${revision.toLowerCase()}:${path}`)).equals(bytes)) return undefined;
      const base = `https://github.com/${repository}/blob/${revision.toLowerCase()}/${path.split('/').map(encodeURIComponent).join('/')}`;
      return (line: number) => `${base}#L${line}`;
    } catch { signal?.throwIfAborted(); return undefined; }
  };
}

async function isSeparateWorkspace(directory: string, entries: Dirent[]): Promise<boolean> {
  if (entries.some(entry => entry.name === '.git')) return true;
  const metadata = entries.find(entry => entry.name === '.svaib');
  if (!metadata) return false;
  if (!metadata.isDirectory()) return true;
  for (const marker of ['platform.json', 'space.json']) {
    try { await lstat(join(directory, '.svaib', marker)); return true; }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  }
  return false;
}

async function readSafeBytes(root: string, path: string) {
  const absolute = join(root, path);
  // realpath detects symlink/junction ancestors as well as the leaf.
  if (await realpath(absolute) !== absolute) throw new Error('indirect path');
  const input = await open(absolute, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const stat = await input.stat();
    if (!stat.isFile() || stat.size > MAX_FILE) throw new Error('unreadable file');
    const buffer = Buffer.alloc(stat.size + 1);
    const { bytesRead } = await input.read(buffer, 0, buffer.length, 0);
    if (bytesRead !== stat.size || await realpath(absolute) !== absolute) throw new Error('changed file');
    const after = await lstat(absolute);
    if (after.ino !== stat.ino || after.dev !== stat.dev || after.mtimeMs !== stat.mtimeMs || after.size !== stat.size) throw new Error('changed file');
    return buffer.subarray(0, bytesRead);
  } finally { await input.close(); }
}

const utf8 = new TextDecoder('utf-8', { fatal: true });
const readSafe = async (root: string, path: string) => utf8.decode(await readSafeBytes(root, path));

export async function readCurrentTasksLocalMarkdown(root: string, path: string) {
  const segments = path.split('/');
  if (!/\.m(?:d|arkdown)$/iu.test(path) || segments.some(part => !part || part.startsWith('.') || privateFolder(part) || /[\\:\x00-\x1f\x7f]/u.test(part))) throw new Error('Недоступный путь.');
  for (let index = 1; index < segments.length; index++) {
    const directory = join(root, ...segments.slice(0, index));
    if (await realpath(directory) !== directory || await isSeparateWorkspace(directory, await readdir(directory, { withFileTypes: true }))) throw new Error('За пределами рабочей копии.');
  }
  const bytes = await readSafeBytes(root, path);
  return { text: utf8.decode(bytes), hash: createHash('sha256').update(bytes).digest('hex') };
}

export function localMarkdownReferences(raw: string, source: string) {
  return [...raw.replace(/`[^`]*`/gu, ' ').matchAll(markdownLink)].flatMap(match => {
    if (match[0].startsWith('!')) return [];
    const target = match[2] ?? match[3];
    const [rawPath, ...fragmentParts] = target.split('#');
    if (rawPath.includes('?') || (!rawPath && !fragmentParts.length)) return [];
    try {
      const path = rawPath ? relativeTarget(source, decodeURIComponent(rawPath)) : source;
      if (!path || !/\.m(?:d|arkdown)$/iu.test(path)) return [];
      const fragment = fragmentParts.length ? decodeURIComponent(fragmentParts.join('#')) : '';
      if (fragment.length > 240 || /[\x00-\x1f\x7f]/u.test(fragment)) return [];
      return [{ label: plain(match[1]).slice(0, 300) || path, path, fragment }];
    } catch { return []; }
  });
}

export async function collectCurrentTasks(options: CollectOptions) {
  const root = await realpath(resolve(options.root));
  const aliases = new Map<string, Set<string>>();
  const people = new Map<string, string>();
  let meId: string | undefined, initialOwnerId: string | undefined;
  function add(person: Person) {
    const name = person.name.trim();
    if (!name || name.length > 300) return;
    const key = taskTextKey(name);
    if (!people.has(key) && people.size >= 300) { capped = true; return; }
    people.set(key, name);
    for (const alias of [name, ...(person.aliases ?? [])]) {
      const key = taskTextKey(alias);
      if (!key) continue;
      const names = aliases.get(key) ?? new Set(); names.add(name); aliases.set(key, names);
    }
  }
  let viewer = options.viewer;
  let viewerIdentityMatched = false;
  const files = new Map<string, string>(); // source path → owning object path
  const objects = new Map<string, string>();
  let directories = 0, skipped = 0, conflicts = 0, omittedRecords = 0, read = 0, legacy = 0, unknown = 0, ambiguous = 0, unlinked = 0, capped = false;
  const parseStats: ParseStats = { mirrors: 0 };
  const profiles = new Map<string, string>();
  async function readProfile(path: string) {
    try {
      const md = await readSafe(root, path);
      const name = md.match(/^#[ \t]+([\p{L}][\p{L}\p{M}.'’ -]{0,110}?)\s+[-—–]\s+профиль(?=:|[ \t]*$)/imu)?.[1];
      if (!name) return;
      profiles.set(path, name);
      add({ name, aliases: [name.split(/\s+/u)[0], ...(path === options.viewerProfilePath && options.viewer ? [options.viewer] : [])] });
      if (path === options.viewerProfilePath) { viewer = name; viewerIdentityMatched = true; }
    } catch { /* A linked unreadable profile must not fall back to a display name. */ }
  }
  async function expandedActive(rel: string, object: string, depth: number): Promise<void> {
    options.signal?.throwIfAborted();
    if (++directories > MAX_DIRS || depth > 45 || files.size >= MAX_FILES) { capped = true; return; }
    const absolute = join(root, rel);
    if (await realpath(absolute) !== absolute) throw new Error('indirect path');
    const entries = await readdir(absolute, { withFileTypes: true });
    if (await isSeparateWorkspace(absolute, entries)) return;
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name, 'ru'))) {
      if (files.size >= MAX_FILES) { capped = true; break; }
      if (excludedFolder.test(entry.name.replace(/\.md$/iu, '')) || omit.test(entry.name)) continue;
      if (entry.isDirectory()) await expandedActive(`${rel}/${entry.name}`, object, depth + 1);
      else if (entry.isFile() && entry.name !== 'README.md' && entry.name.endsWith('.md')) files.set(`${rel}/${entry.name}`, object);
    }
  }
  async function walk(rel: string, depth: number) {
    options.signal?.throwIfAborted();
    if (++directories > MAX_DIRS || depth > 45 || files.size >= MAX_FILES) { capped = true; return; }
    const absolute = join(root, rel);
    if (await realpath(absolute) !== absolute) throw new Error('indirect directory');
    const entries = await readdir(absolute, { withFileTypes: true });
    if (rel && await isSeparateWorkspace(absolute, entries)) return;
    const names = new Set(entries.filter(entry => entry.isFile()).map(entry => entry.name));
    if (rel.split('/').at(-1) === '00_команда') {
      for (const name of [...names].sort()) {
        if (/^\p{L}[\p{L}\p{M}-]*\.md$/u.test(name) && name !== 'README.md') await readProfile(`${rel}/${name}`);
      }
    } else if (rel.split('/').includes('00_команда')) {
      for (const name of ['профиль.md', 'profile.md']) if (names.has(name)) await readProfile(`${rel}/${name}`);
    }
    const canon = entries.find(entry => entry.name === '_делаем.md');
    const alternatives = [...names].filter(name => activeNames.test(name)).sort();
    const expanded = entries.find(entry => entry.name === '_делаем');
    const active = canon?.name ?? (!expanded && alternatives.length === 1 ? alternatives[0] : undefined);
    if (active) { files.set(rel ? `${rel}/${active}` : active, rel); if (expanded) conflicts++; }
    else if (expanded?.isDirectory()) {
      try { await expandedActive(rel ? `${rel}/_делаем` : '_делаем', rel, depth + 1); }
      catch { options.signal?.throwIfAborted(); skipped++; }
    } else if (expanded) skipped++;
    else if (alternatives.length > 1) conflicts++;
    if (rel && (active || expanded || names.has('_вводная.md') || names.has('_решения.md') || names.has('_хроника.md') || names.has('_планы.md') || rel === '00_компания')) {
      let label = rel.split('/').at(-1)!.replace(/^\d{2}_/u, '').replace(/-/gu, ' ');
      if (names.has('README.md')) {
        try {
          const readme = await readSafe(root, `${rel}/README.md`);
          label = (readme.match(/^#\s+(.+)$/mu)?.[1] ?? label).trim().slice(0, 300) || label;
        } catch { /* Directory name remains a useful label. */ }
      }
      objects.set(rel, label);
    }
    for (const child of entries.sort((a, b) => a.name.localeCompare(b.name, 'ru'))) {
      if (directories >= MAX_DIRS || files.size >= MAX_FILES) { capped = true; break; }
      if (child.isDirectory() && !excludedFolder.test(child.name) && (!omit.test(child.name) || /^00_/u.test(child.name))) {
        try { await walk(rel ? `${rel}/${child.name}` : child.name, depth + 1); }
        catch { options.signal?.throwIfAborted(); skipped++; }
      }
    }
  }
  await walk('', 0);
  for (const person of options.people ?? []) {
    const identity = [person.name, ...(person.aliases ?? [])].map(name => knownNames(name, aliases))
      .find(match => match.names.length === 1)?.names[0];
    add(identity ? { name: identity, aliases: [person.name, ...(person.aliases ?? [])] } : person);
  }
  const profileNames = new Map<string, number>();
  for (const name of profiles.values()) profileNames.set(taskTextKey(name), (profileNames.get(taskTextKey(name)) ?? 0) + 1);
  for (const [path, name] of profiles) {
    const key = taskTextKey(name);
    if (!people.has(key) || profileNames.get(key)! > 1) profiles.delete(path);
  }
  for (const values of aliases.values()) {
    if ([...values].some(value => (profileNames.get(taskTextKey(value)) ?? 0) > 1)) {
      // A string identity cannot distinguish two profiles with the same exact name.
      values.add('');
    }
  }
  if (viewer) {
    const identity = knownNames(viewer, aliases);
    if (identity.ambiguous) throw new Error('Имя пользователя не совпало с одним профилем.');
    viewerIdentityMatched ||= identity.names.length === 1;
    viewer = identity.names[0] ?? viewer;
    add({ name: viewer });
  }

  const items: CurrentTasks['items'] = [];
  const localReferences = new Map<string, { raw: string; fileHash: string }>();
  const readPaths = new Map<string, { records: number; references: boolean }>();
  const linker = await githubLinker(root, options.githubBlobBase, options.signal);
  const viewerKey = viewer ? taskTextKey(viewer) : undefined;
  let viewerHasAssignment = false;
  const groupPath = (relative: string) => {
    const result: CurrentTasks['items'][number]['groups'] = [];
    for (let current = relative; current && current !== '.'; current = dirname(current).replace(/\\/gu, '/')) {
      const label = objects.get(current);
      if (label) result.unshift({ id: id('group', current), label });
    }
    return result.length ? result : [{ id: 'root', label: 'Пространство' }];
  };
  for (const [path, relative] of files) {
    options.signal?.throwIfAborted();
    let md: string, bytes: Buffer;
    try { bytes = await readSafeBytes(root, path); md = utf8.decode(bytes); } catch { skipped++; continue; }
    read++;
    if (/\b\d{2}_active\.md$/u.test(path)) legacy++;
    const groups = groupPath(relative);
    const mirrorBefore = parseStats.mirrors;
    const records = parseCurrentTaskLines(md, aliases, parseStats, { path, profiles });
    readPaths.set(path, { records: records.length, references: parseStats.mirrors > mirrorBefore });
    if (!records.length) continue;
    if (!currentTaskSourceSchema.safeParse({ path, line: 1 }).success || groups.length > 20) { omittedRecords += records.length; continue; }
    const link = await linker?.(path, bytes);
    const rawLines = md.split(/\r?\n/u);
    const fileHash = options.includeLocalReferences ? createHash('sha256').update(bytes).digest('hex') : undefined;
    if (options.githubBlobBase && !link) unlinked++;
    for (const record of records) {
      if (record.ownerUnknown) unknown++;
      if (record.unresolved) ambiguous++;
      viewerHasAssignment ||= !!viewerKey && record.names.some(name => taskTextKey(name) === viewerKey);
      const ownerIds = [...new Set(record.names.map(name => id('owner', taskTextKey(name))))];
      if (items.length >= 2000 || record.title.length > 1600 || ownerIds.length > 20) { omittedRecords++; continue; }
      const url = link?.(record.line);
      const taskId = id('task', [path, record.line]);
      const raw = rawLines[record.line - 1];
      if (fileHash) localReferences.set(taskId, { raw, fileHash });
      items.push({ id: taskId, title: record.title, groups, ownerIds,
        sourceFingerprint: createHash('sha256').update(raw).digest('hex'),
        deadline: record.deadline, ...(record.status ? { status: record.status } : {}),
        ...(record.ownerUnknown ? { ownerUnknown: true } : {}), source: { path, line: record.line, ...(url && url.length <= 2000 ? { url } : {}) } });
    }
  }
  if (viewerKey && people.has(viewerKey)) meId = id('owner', viewerKey);
  if (options.filter) {
    const value = options.filter === 'me' ? viewer : options.filter;
    if (!value) throw new Error('Не удалось определить, чьи задачи показать.');
    const resolved = knownNames(value, aliases);
    const key = taskTextKey(resolved.names.length === 1 ? resolved.names[0] : value);
    if (resolved.ambiguous || resolved.names.length > 1 || !people.has(key)) throw new Error('Ответственный не найден однозначно.');
    initialOwnerId = id('owner', key);
  }
  const owners = [...people].map(([key, name]) => ({ id: id('owner', key), name })).sort((a, b) => a.name.localeCompare(b.name, 'ru'));
  const unmatchedViewer = !!viewer && !viewerIdentityMatched && !viewerHasAssignment && items.length > 0;
  const uncheckedMirrors = (parseStats.mirrorRefs ?? []).filter(({ path, target }) => {
    const checked = target && target !== path ? readPaths.get(target) : undefined;
    return !checked || (!checked.records && checked.references);
  }).length;
  const notes = ['Не входят закрытые и отложенные задачи, архив, личные папки, встречи и другие рабочие пространства.'];
  if (legacy) notes.push(`Прочитано файлов прежнего формата active: ${legacy}.`);
  if (parseStats.mirrors) notes.push(`Пропущено блоков с повтором задач из источников: ${parseStats.mirrors}.`);
  if (uncheckedMirrors) notes.push(`Не подтверждены источники, на которые ссылаются выборки: ${uncheckedMirrors}. Копии не вошли в снимок.`);
  if (parseStats.unsupported) notes.push(`Не распознан формат пронумерованных записей: ${parseStats.unsupported}. Проверьте исходные секции задач.`);
  if (unknown) notes.push(`Записей, где не удалось распознать всех ответственных: ${unknown}. Они видны в режиме «Все».`);
  if (ambiguous) notes.push(`Не удалось однозначно сопоставить ответственных: ${ambiguous}.`);
  if (unmatchedViewer) notes.push('Имя для фильтра «Мои» не удалось сопоставить с профилем или записью. Проверьте написание имени и режим «Все».');
  if (skipped) notes.push(`Не удалось проверить папки или файлы: ${skipped}.`);
  if (conflicts) notes.push(`Есть неоднозначные источники текущей работы: ${conflicts}. При наличии _делаем.md прочитан он.`);
  if (capped) notes.push('Не все папки, файлы или профили вошли в снимок из-за ограничения размера или глубины.');
  if (omittedRecords) notes.push(`Записей за пределами поддерживаемого размера или формы: ${omittedRecords}. Уточните область снимка.`);
  if (unlinked) notes.push(`Для ${unlinked} файлов не подтверждена точная версия GitHub. У их задач показаны файл и строка без ссылки.`);
  const data: CurrentTasks = { capturedAt: options.capturedAt ?? new Date().toISOString(),
    ...(options.workspaceKey ? { workspaceKey: options.workspaceKey } : {}),
    coverage: { files: read, complete: !skipped && !capped && !ambiguous && !conflicts && !omittedRecords && !unmatchedViewer && !uncheckedMirrors && !parseStats.unsupported, notes }, owners, items,
    ...(meId ? { meId } : {}), ...(initialOwnerId ? { initialOwnerId } : {}), grouped: options.grouped ?? true, deduplicate: options.deduplicate ?? true };
  const document: ViewDocument = { schemaVersion: 1, title: 'Текущие задачи', layout: 'stack',
    description: 'Снимок текущей работы по доступным объектам и проектам. Исходные задачи не меняются.',
    blocks: [{ id: 'current-tasks', type: 'current-tasks', version: 1, title: 'Текущие задачи', data }] };
  const payloadSize = () => Buffer.byteLength(JSON.stringify(document));
  if (payloadSize() > MAX_BYTES) {
    data.coverage.complete = false;
    notes.push('Часть задач не вошла в снимок из-за ограничения размера. Уточните область источников.');
    let low = 0, high = items.length;
    while (low < high) {
      const mid = Math.ceil((low + high) / 2);
      data.items = items.slice(0, mid);
      if (payloadSize() <= MAX_BYTES) low = mid;
      else high = mid - 1;
    }
    data.items = items.slice(0, low);
  }
  currentTasksSchema.parse(data);
  return { document, data, sourceHash: createHash('sha256').update(JSON.stringify({ ...data, capturedAt: null })).digest('hex'), localReferences };
}
