import { z } from 'zod/v4';

// JSON Schema also runs in gateway. Keep safety constraints representable there.
const key = z.string().regex(/^[a-z0-9][a-z0-9-]{0,79}$/);
const label = z.string().min(1).max(300);
const pathSegment = '(?!\\.|_?(?:личное|private|архив|archive|встречи|meetings|входящее|inbox)(?:[/_-]|\\s+\\d{4}|$))[^/\\\\:\\x00-\\x1f\\x7f]+';
const taskPath = z.string().max(1000).regex(new RegExp(`^(?:${pathSegment}/)*(?:(?:_делаем|[0-9]{2}_active)\\.md|_делаем/(?:${pathSegment}/)*${pathSegment}\\.md)(?![\\s\\S])`));
export const currentTaskSourceSchema = z.object({ path: taskPath, line: z.number().int().min(1).max(2_000_000),
  url: z.string().max(2000).regex(/^https:\/\/[A-Za-z0-9.-]+(?::[0-9]{1,5})?(?:[/?#][^\s\\]*)?$/).optional(),
}).strict();
export const taskStatuses = ['open', 'in-progress', 'waiting', 'blocked'] as const;
const taskDeadlineSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('date'), date: z.iso.date() }).strict(),
  z.object({ kind: z.literal('none') }).strict(),
  z.object({ kind: z.literal('unresolved') }).strict(),
]);
export const currentTasksSchema = z.object({
  capturedAt: z.iso.datetime(),
  workspaceKey: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  coverage: z.object({ files: z.number().int().nonnegative(), complete: z.boolean(), notes: z.array(label).max(16) }).strict(),
  owners: z.array(z.object({ id: key, name: label }).strict()).max(300),
  meId: key.optional(), initialOwnerId: key.optional(), grouped: z.boolean(), deduplicate: z.boolean(),
  items: z.array(z.object({
    id: key, title: z.string().min(1).max(1600), ownerIds: z.array(key).max(20), ownerUnknown: z.literal(true).optional(),
    sourceFingerprint: z.string().regex(/^[a-f0-9]{64}$/).optional(),
    deadline: taskDeadlineSchema.optional(), status: z.enum(taskStatuses).optional(),
    groups: z.array(z.object({ id: key, label }).strict()).min(1).max(20), duplicateKey: key.optional(),
    source: currentTaskSourceSchema,
  }).strict()).max(2000),
}).strict();

export type CurrentTasks = z.infer<typeof currentTasksSchema>;
export type CurrentTask = CurrentTasks['items'][number];
export type TaskSource = CurrentTask['source'];
export type LocalTaskLink = { href: string; label: string; path: string };
export type LocalTaskLinks = Record<string, { source: LocalTaskLink; documents: LocalTaskLink[] }>;
export type TaskStatus = typeof taskStatuses[number];
export type TaskDeadlineMode = 'any' | 'dated' | 'none' | 'unresolved' | 'overdue' | 'today' | 'next-week' | 'range';
export type TaskFilters = { branchId?: string; status?: TaskStatus; deadline?: TaskDeadlineMode; from?: string; to?: string; today?: string; weekEnd?: string };
export type TaskSort = 'source' | 'deadline-asc' | 'deadline-desc' | 'title' | 'branch' | 'owner';
export const taskViewPlaceSchema = z.object({
  owner: key.nullable(), grouped: z.boolean(), deduplicate: z.boolean(),
  branch: key.or(z.literal('')), status: z.enum(taskStatuses).or(z.literal('')),
  deadline: z.enum(['any', 'dated', 'none', 'unresolved', 'overdue', 'today', 'next-week', 'range']),
  from: z.iso.date().or(z.literal('')), to: z.iso.date().or(z.literal('')),
  sort: z.enum(['source', 'deadline-asc', 'deadline-desc', 'title', 'branch', 'owner']),
  open: z.array(key).max(5000), coverage: z.boolean(),
  scroll: z.object({ top: z.number().min(0).max(10_000_000), id: key.optional(),
    snapshotRevision: z.number().int().positive().optional(),
    offset: z.number().min(-10_000_000).max(10_000_000).optional() }).strict(),
}).strict();
export type TaskViewPlace = z.infer<typeof taskViewPlaceSchema>;
export type TaskGroup = { id: string; label: string; items: CurrentTask[]; children: TaskGroup[]; count: number };

export function stableTaskUrl(source: TaskSource) {
  if (!source.url) return true;
  let url: URL;
  try { url = new URL(source.url); } catch { return false; }
  if (!['github.com', 'www.github.com'].includes(url.hostname.toLowerCase().replace(/\.$/u, ''))) return true;
  const match = /^\/[^/]+\/[^/]+\/blob\/[\da-f]{40}\/(.+)$/iu.exec(url.pathname);
  if (!match || url.search || url.hash !== `#L${source.line}`) return false;
  let path: string;
  try { path = decodeURIComponent(match[1]); } catch { return false; }
  if (path.split('/').some(segment => !segment || segment === '.' || segment === '..')) return false;
  return path === source.path || path.endsWith(`/${source.path}`);
}

export function tasksIntegrity(data: CurrentTasks) {
  const owners = new Set(data.owners.map(person => person.id));
  const groups = new Map<string, string>();
  const ids = new Set<string>();
  if (owners.size !== data.owners.length || [data.meId, data.initialOwnerId].some(id => id && !owners.has(id))) return false;
  for (const item of data.items) {
    if (ids.has(item.id) || !stableTaskUrl(item.source) || new Set(item.ownerIds).size !== item.ownerIds.length || item.ownerIds.some(id => !owners.has(id))) return false;
    if (item.deadline?.kind === 'date' && item.deadline.date.startsWith('0000-')) return false;
    ids.add(item.id);
    const parents = new Set<string>();
    for (const group of item.groups) {
      const signature = JSON.stringify([group.label, [...parents]]);
      if (parents.has(group.id) || (groups.has(group.id) && groups.get(group.id) !== signature)) return false;
      parents.add(group.id); groups.set(group.id, signature);
    }
  }
  return true;
}

export const taskTextKey = (title: string) => title.normalize('NFC').trim().replace(/\s+/gu, ' ').toLocaleLowerCase('ru');

export function taskDateText(date: Date) {
  return [String(date.getFullYear()).padStart(4, '0'), String(date.getMonth() + 1).padStart(2, '0'), String(date.getDate()).padStart(2, '0')].join('-');
}

function matchesTaskFilters(task: CurrentTask, filters: TaskFilters) {
  if (filters.branchId && !task.groups.some(group => group.id === filters.branchId)) return false;
  if (filters.status && (task.status ?? 'open') !== filters.status) return false;
  const due = task.deadline;
  switch (filters.deadline) {
    case 'dated': return due?.kind === 'date';
    case 'none': return due?.kind === 'none';
    case 'unresolved': return !due || due.kind === 'unresolved';
    case 'overdue': return due?.kind === 'date' && !!filters.today && due.date < filters.today;
    case 'today': return due?.kind === 'date' && due.date === filters.today;
    case 'next-week': return due?.kind === 'date' && !!filters.today && !!filters.weekEnd && due.date >= filters.today && due.date <= filters.weekEnd;
    case 'range': return due?.kind === 'date' && (!filters.from || due.date >= filters.from) && (!filters.to || due.date <= filters.to);
    default: return true;
  }
}

export function taskBranchChoices(items: CurrentTask[]) {
  const choices = new Map<string, string>();
  for (const task of items) {
    for (const [index, group] of task.groups.entries()) {
      if (!choices.has(group.id)) choices.set(group.id, task.groups.slice(0, index + 1).map(node => node.label).join(' / '));
    }
  }
  return [...choices].map(([id, label]) => ({ id, label })).sort((a, b) => a.label.localeCompare(b.label, 'ru'));
}

const taskCollator = new Intl.Collator('ru', { numeric: true, sensitivity: 'base' });
function taskComparator(sort: Exclude<TaskSort, 'source'>, data: CurrentTasks) {
  const names = new Map(data.owners.map(person => [person.id, person.name]));
  const title = (task: CurrentTask) => task.title.replace(/^[^\p{L}\p{N}]+/u, '');
  const branch = (task: CurrentTask) => task.groups.map(group => group.label).join(' / ');
  const ownerName = (task: CurrentTask) => task.ownerIds.map(id => names.get(id) ?? '').filter(Boolean).sort(taskCollator.compare).join(', ');
  return (a: CurrentTask, b: CurrentTask) => {
    let order = 0;
    if (sort === 'deadline-asc' || sort === 'deadline-desc') {
      const left = a.deadline?.kind === 'date' ? a.deadline.date : '';
      const right = b.deadline?.kind === 'date' ? b.deadline.date : '';
      order = left && right ? (left < right ? -1 : left > right ? 1 : 0) * (sort === 'deadline-asc' ? 1 : -1)
        : Number(!left) - Number(!right);
    } else if (sort === 'branch') order = taskCollator.compare(branch(a), branch(b));
    else if (sort === 'owner') {
      const left = ownerName(a), right = ownerName(b);
      order = Number(!left) - Number(!right) || taskCollator.compare(left, right);
    }
    return order || taskCollator.compare(title(a), title(b));
  };
}

export function projectTasks(data: CurrentTasks, owner: string | null, deduplicate: boolean, filters: TaskFilters = {}, sort: TaskSort = 'source') {
  const items: { task: CurrentTask; sources: TaskSource[]; taskIds: string[] }[] = [];
  const seen = new Map<string, typeof items[number]>();
  let duplicates = 0;
  for (const task of data.items) {
    if ((owner !== null && !task.ownerIds.includes(owner)) || !matchesTaskFilters(task, filters)) continue;
    const sourceKey = JSON.stringify(['source', task.source.path, task.source.line]);
    const duplicateKey = JSON.stringify(task.duplicateKey
      ? ['verified', task.duplicateKey]
      : ['record', task.groups.at(-1)?.id, taskTextKey(task.title), [...task.ownerIds].sort(), task.ownerUnknown ?? false, task.deadline, task.status ?? 'open']);
    const existing = deduplicate ? seen.get(sourceKey) ?? seen.get(duplicateKey) : undefined;
    if (existing) {
      if (!existing.sources.some(s => s.path === task.source.path && s.line === task.source.line)) existing.sources.push(task.source);
      existing.taskIds.push(task.id);
      seen.set(sourceKey, existing); seen.set(duplicateKey, existing); duplicates++;
    } else {
      const display = { task, sources: [task.source], taskIds: [task.id] }; items.push(display);
      seen.set(sourceKey, display); seen.set(duplicateKey, display);
    }
  }
  const roots: TaskGroup[] = [];
  const byId = new Map<string, TaskGroup>();
  for (const { task } of items) {
    let siblings = roots;
    for (const node of task.groups) {
      let group = byId.get(node.id);
      if (!group) {
        group = { ...node, items: [], children: [], count: 0 };
        byId.set(node.id, group); siblings.push(group);
      }
      group.count++;
      siblings = group.children;
    }
    byId.get(task.groups.at(-1)!.id)!.items.push(task);
  }
  if (sort !== 'source') {
    const compare = taskComparator(sort, data);
    items.sort((a, b) => compare(a.task, b.task));
    for (const group of byId.values()) {
      group.items.sort(compare);
      if (sort === 'branch') group.children.sort((a, b) => taskCollator.compare(a.label, b.label));
    }
    if (sort === 'branch') roots.sort((a, b) => taskCollator.compare(a.label, b.label));
  }
  return { items, groups: roots, duplicates };
}
