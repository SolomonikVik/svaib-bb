import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { TaskSelection } from '../src/model';
import { ViewAgentPrompt } from './ViewAgentPrompt';
import { projectTasks, taskBranchChoices, taskDateText, taskStatuses, type CurrentTasks, type LocalTaskLink, type LocalTaskLinks, type TaskDeadlineMode, type TaskGroup, type TaskSort, type TaskSource, type TaskStatus } from '../src/current-tasks';
import './current-tasks.css';

export type OpenTaskSource = (source: TaskSource) => boolean;
const statusLabel: Record<TaskStatus, string> = { open: 'Открыта', 'in-progress': 'В работе', waiting: 'Ожидает', blocked: 'Заблокирована' };

type SelectionCommand = { action: 'mark' | 'unmark'; taskIds: string[] } | { action: 'clear' };
export function CurrentTasksPanel({ data, openSource, localTaskLinks, shareUrl, shared = false,
  selection, serverSelection, onSelect, initialPlace, onPlace, onSend, onLaunch, agentPrompt, savingSelection, sendingBlocked }: { data: CurrentTasks; openSource?: OpenTaskSource; localTaskLinks?: LocalTaskLinks;
  shareUrl?: string; shared?: boolean; selection?: TaskSelection; serverSelection?: boolean; onSelect?: (command: SelectionCommand) => void;
  initialPlace?: import('../src/current-tasks').TaskViewPlace; onPlace?: (place: import('../src/current-tasks').TaskViewPlace) => void;
  onSend?: (instruction: string) => Promise<boolean>; onLaunch?: () => void; agentPrompt?: string; savingSelection?: boolean; sendingBlocked?: boolean }) {
  const [owner, setOwner] = useState<string | null>(initialPlace ? initialPlace.owner : data.initialOwnerId ?? null);
  const [grouped, setGrouped] = useState(initialPlace?.grouped ?? data.grouped);
  const deduplicate = false;
  const [branch, setBranch] = useState(initialPlace?.branch ?? '');
  const [status, setStatus] = useState<TaskStatus | ''>(initialPlace?.status ?? '');
  const [deadline, setDeadline] = useState<TaskDeadlineMode>(initialPlace?.deadline ?? 'any');
  const [from, setFrom] = useState(initialPlace?.from ?? '');
  const [to, setTo] = useState(initialPlace?.to ?? '');
  const [open, setOpen] = useState(initialPlace?.open ?? []);
  const [coverage, setCoverage] = useState(initialPlace?.coverage ?? false);
  const [notice, setNotice] = useState('');
  const [sharing, setSharing] = useState(false);
  const [copyStatus, setCopyStatus] = useState('');
  const [instruction, setInstruction] = useState('');
  const [localMarked, setMarked] = useState<Set<string>>(() => new Set());
  const marked = useMemo(() => selection || shared || serverSelection ? new Set(selection?.selectedIds) : localMarked,
    [selection, localMarked, shared, serverSelection]);
  const [sort, setSort] = useState<TaskSort>(initialPlace?.sort ?? 'source');
  const selectId = useId();
  const root = useRef<HTMLDivElement>(null);
  const scroll = useRef(initialPlace?.scroll ?? { top: 0 });
  const options = { owner, grouped, deduplicate, branch, status, deadline, from, to, sort, open, coverage };
  const latest = useRef({ options, onPlace, snapshotRevision: selection?.snapshotRevision });
  latest.current = { options, onPlace, snapshotRevision: selection?.snapshotRevision };
  const written = useRef(JSON.stringify({ ...options, scroll: scroll.current }));
  function persist() {
    const place = { ...latest.current.options, scroll: scroll.current };
    const stamp = JSON.stringify(place);
    if (written.current !== stamp) { written.current = stamp; latest.current.onPlace?.(place); }
  }
  useEffect(() => { persist(); }, [owner, grouped, deduplicate, branch, status, deadline, from, to, sort, open, coverage]);
  useLayoutEffect(() => {
    const list = root.current;
    const area = list?.closest<HTMLElement>('.view-bb-page');
    if (!list || !area || !onPlace) return;
    const rows = () => Array.from(list.querySelectorAll<HTMLElement>('[data-task-id]'));
    const previous = scroll.current;
    if (previous.top || previous.id) {
      const match = previous.snapshotRevision === latest.current.snapshotRevision
        ? rows().find(row => row.dataset.taskId === previous.id && row.getClientRects().length) : undefined;
      area.scrollTop = match && previous.offset !== undefined
        ? area.scrollTop + match.getBoundingClientRect().top - area.getBoundingClientRect().top - previous.offset
        : previous.top;
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    function captureScroll() {
      timer = undefined;
      const edge = area!.getBoundingClientRect().top;
      const visible = rows().find(row => row.getBoundingClientRect().bottom > edge && row.getClientRects().length);
      const snapshotRevision = latest.current.snapshotRevision;
      scroll.current = { top: Math.max(0, area!.scrollTop), ...(snapshotRevision === undefined ? {} : { snapshotRevision }),
        ...(visible?.dataset.taskId ? { id: visible.dataset.taskId, offset: visible.getBoundingClientRect().top - edge } : {}) };
      persist();
    }
    const track = () => { timer ??= setTimeout(captureScroll, 100); };
    area.addEventListener('scroll', track, { passive: true });
    return () => { area.removeEventListener('scroll', track); if (timer) { clearTimeout(timer); captureScroll(); } };
  }, [!!onPlace]);
  const names = useMemo(() => new Map(data.owners.map(person => [person.id, person.name])), [data.owners]);
  const activeOwner = owner && names.has(owner) ? owner : null;
  const hasUnknownOwners = data.items.some(item => item.ownerUnknown);
  const branches = useMemo(() => taskBranchChoices(data.items), [data.items]);
  const statuses = useMemo(() => taskStatuses.filter(value => data.items.some(task => (task.status ?? 'open') === value)), [data.items]);
  const hasStatuses = statuses.some(value => value !== 'open');
  const branchId = branches.some(choice => choice.id === branch) ? branch : '';
  const activeStatus = status && hasStatuses && statuses.includes(status) ? status : '';
  const invalidRange = deadline === 'range' && !!from && !!to && from > to;
  const now = new Date();
  const today = taskDateText(now);
  const weekEnd = taskDateText(new Date(now.getFullYear(), now.getMonth(), now.getDate() + 6));
  const { items, groups, duplicates } = useMemo(() => projectTasks(data, activeOwner, deduplicate, {
    branchId, status: activeStatus || undefined, deadline, from, to, today, weekEnd,
  }, sort), [data, activeOwner, deduplicate, branchId, activeStatus, deadline, from, to, today, weekEnd, sort]);
  const hasFilters = activeOwner !== (data.initialOwnerId ?? null) || !!branchId || !!activeStatus || deadline !== 'any';
  const rows = new Map(items.map(item => [item.task.id, item]));
  const hasMarks = data.items.some(task => marked.has(task.id));

  function sourceLink(source: TaskSource) {
    const address = `${source.path}:${source.line}`;
    const id = `${source.path}#${source.line}`;
    if (openSource) return <button key={id} type="button" className="view-task-link" onClick={() => {
      if (!openSource(source)) setNotice(`Не удалось открыть ${address}. Проверьте, что исходная папка доступна.`);
      else setNotice('');
    }}>{address}</button>;
    if (source.url) return <a key={id} href={source.url} target="_blank" rel="noopener noreferrer">{address}</a>;
    return <span key={id} className="view-task-locator">{address}</span>;
  }
  function localLink(link: LocalTaskLink, label = link.label) {
    return <a key={link.href} href={link.href} target="_blank" rel="noopener noreferrer" title={link.path}>{label}</a>;
  }
  function row(task: CurrentTasks['items'][number]) {
    const namedOwners = task.ownerIds.map(id => names.get(id)).join(', ');
    const entry = rows.get(task.id)!;
    const checked = entry.taskIds.every(id => marked.has(id));
    const mixed = !checked && entry.taskIds.some(id => marked.has(id));
    const local = localTaskLinks?.[task.id];
    const secondary = new Map<string, LocalTaskLink>();
    if (local && localTaskLinks) for (const id of entry.taskIds) {
      const related = localTaskLinks[id];
      if (!related) continue;
      if (related.source.href !== local.source.href) secondary.set(related.source.href, related.source);
      for (const link of related.documents) if (!secondary.has(link.href)) secondary.set(link.href, link);
    }
    return <li key={task.id} data-task-id={task.id}>
      <label className="view-task-mark">
        <input type="checkbox" checked={checked} disabled={!!(serverSelection || shared || selection) && !onSelect}
          ref={element => { if (element) element.indeterminate = mixed; }}
          onChange={event => {
            const value = event.target.checked;
            if (serverSelection || shared || selection) {
              onSelect?.({ action: value ? 'mark' : 'unmark', taskIds: entry.taskIds });
              return;
            }
            setMarked(previous => {
              const next = new Set(previous);
              for (const id of entry.taskIds) if (value) next.add(id); else next.delete(id);
              return next;
            });
          }} />
        <strong>{task.title}</strong>
      </label>
      <small className="view-task-meta">{namedOwners || (task.ownerUnknown ? 'Ответственный не распознан' : 'Не назначен')}{namedOwners && task.ownerUnknown && ' · Другие ответственные не распознаны'}{!grouped && ` · ${task.groups.map(group => group.label).join(' / ')}`}</small>
      {(task.status && task.status !== 'open' || task.deadline?.kind === 'date' || task.deadline?.kind === 'unresolved') && <small className="view-task-facts">
        {task.status && task.status !== 'open' && <span>{statusLabel[task.status]}</span>}
        {task.deadline?.kind === 'date' && <span>Срок <time dateTime={task.deadline.date}>{task.deadline.date.split('-').reverse().join('.')}</time></span>}
        {task.deadline?.kind === 'unresolved' && <span>Срок не распознан</span>}
      </small>}
      {local ? <>
        <small className="view-task-sources">{localLink(local.source, 'Открыть задачу')}</small>
        {secondary.size > 0 && <details className="view-task-local-docs"><summary>Связанные документы · {secondary.size}</summary>
          <small className="view-task-sources">{[...secondary.values()].map(link => localLink(link))}</small>
        </details>}
      </> : <small className="view-task-sources">{entry.sources.map(sourceLink)}</small>}
    </li>;
  }
  function groupNode(group: TaskGroup) {
    return <details key={group.id} className="view-task-group" open={open.includes(group.id)}
      onToggle={event => { const expanded = event.currentTarget.open; setOpen(previous => previous.includes(group.id) === expanded
        ? previous : expanded ? [...previous, group.id] : previous.filter(id => id !== group.id)); }}>
      <summary><span>{group.label}</span>{' '}<span className="view-task-count">{group.count}</span></summary>
      <div className="view-task-branch">
        {group.items.length > 0 && <ul className="view-current-list">{group.items.map(row)}</ul>}
        {group.children.map(groupNode)}
      </div>
    </details>;
  }
  const date = new Date(data.capturedAt);
  return <div ref={root} className="view-current-tasks">
    {selection?.dropped.length ? <details>
      <summary>После обновления снято отметок: {selection.dropped.length}</summary>
      <ul>{selection.dropped.map(item => <li key={item.id}>{item.title} — {
        item.reason === 'ambiguous' ? 'несколько совпадений' : item.reason === 'source_changed' ? 'запись изменилась' : 'открытая запись не найдена'
      }</li>)}</ul>
    </details> : null}
    {selection && <div className="view-task-mark-actions"><span role="status">Отмечено: {marked.size}{savingSelection && ' · Сохраняю отметки…'}</span>
      {onSelect && marked.size > 0 && <button type="button" className="view-task-reload" onClick={() => onSelect({ action: 'clear' })}>Снять все отметки</button>}
      {onLaunch && marked.size > 0 && <button type="button" className="view-task-reload" disabled={sendingBlocked} onClick={onLaunch}>Новый разговор с отмеченными задачами</button>}
    </div>}
    {onSend && marked.size > 0 && <form className="view-task-share" onSubmit={event => {
      event.preventDefault();
      const sent = instruction.trim();
      if (sendingBlocked) return;
      void onSend(sent).then(ok => { if (ok) setInstruction(latest => latest.trim() === sent ? '' : latest); });
    }}>
      <label>Что сделать с отмеченными задачами? <textarea value={instruction} maxLength={12000} onChange={event => setInstruction(event.target.value)} /></label>
      <button type="submit" className="view-task-reload" disabled={sendingBlocked}>Отправить сообщение с отметками</button>
      {!instruction.trim() && <small>Если поле пустое, будет отправлен черновик из поля ввода этого разговора.</small>}
    </form>}
    {agentPrompt && <ViewAgentPrompt prompt={agentPrompt} />}
    <div className="view-task-controls" role="group" aria-label="Фильтры задач">
      <label htmlFor={selectId}>Ответственный <select id={selectId} value={activeOwner ?? ''} onChange={event => setOwner(event.target.value || null)}>
        <option value="">Все</option>
        {data.meId && <option value={data.meId}>Мои ({names.get(data.meId)})</option>}
        {data.owners.filter(person => person.id !== data.meId).map(person => <option key={person.id} value={person.id}>{person.name}</option>)}
      </select></label>
      <label>Объект или проект <select value={branchId} onChange={event => setBranch(event.target.value)}>
        <option value="">Все объекты и проекты</option>
        {branches.map(choice => <option key={choice.id} value={choice.id}>{choice.label}</option>)}
      </select></label>
      <label>Срок <select value={deadline} onChange={event => setDeadline(event.target.value as TaskDeadlineMode)}>
        <option value="any">Любой срок</option><option value="dated">Есть дата срока</option><option value="none">Без указанного срока</option>
        <option value="unresolved">Срок не определён</option><option value="overdue">Просрочены</option><option value="today">Сегодня</option>
        <option value="next-week">Ближайшие 7 дней</option><option value="range">Выбрать период</option>
      </select></label>
      {hasStatuses && <label>Статус <select value={activeStatus} onChange={event => setStatus(event.target.value as TaskStatus | '')}>
        <option value="">Все статусы</option>{statuses.map(value => <option key={value} value={value}>{statusLabel[value]}</option>)}
      </select></label>}
      <label>Сортировка <select value={sort} onChange={event => setSort(event.target.value as TaskSort)}>
        <option value="source">Как в источниках</option>
        <option value="deadline-asc">Сначала ранние сроки</option>
        <option value="deadline-desc">Сначала поздние сроки</option>
        <option value="title">По названию</option>
        <option value="branch">По объекту или проекту</option>
        <option value="owner">По ответственному</option>
      </select></label>
      {deadline === 'range' && <div className="view-task-range">
        <label>С <input type="date" value={from} max={to || undefined} onChange={event => setFrom(event.target.value)} /></label>
        <label>По <input type="date" value={to} min={from || undefined} onChange={event => setTo(event.target.value)} /></label>
      </div>}
      {hasFilters && <button type="button" className="view-task-reload" onClick={() => {
        setOwner(data.initialOwnerId ?? null); setBranch(''); setStatus(''); setDeadline('any'); setFrom(''); setTo('');
      }}>Сбросить фильтры</button>}
    </div>
    <div className="view-task-display">
      <div className="view-task-options">
        <label><input type="checkbox" checked={grouped} onChange={event => setGrouped(event.target.checked)} /> По объектам и проектам</label>
      </div>
      <div className="view-task-actions">
        {shareUrl && <button type="button" className="view-task-reload" aria-expanded={sharing} onClick={() => { setSharing(!sharing); setCopyStatus(''); }}>Поделиться</button>}
      </div>
    </div>
    {shareUrl && sharing && <section className="view-task-share" aria-label="Поделиться снимком">
      <p>Ссылку откроет назначенный получатель после входа в svaib.</p>
      <label>Ссылка на снимок <input readOnly value={shareUrl} onFocus={event => event.target.select()} /></label>
      <button type="button" className="view-task-reload" onClick={() => { void Promise.resolve().then(() => navigator.clipboard.writeText(shareUrl))
        .then(() => setCopyStatus('Ссылка скопирована.'), () => setCopyStatus('Скопируйте ссылку из поля.')); }}>Скопировать ссылку</button>
      {copyStatus && <p role="status">{copyStatus}</p>}
    </section>}
    <p className="view-task-results" role="status"><strong>Задач: {items.length}</strong>{duplicates > 0 && <span> · Схлопнуто дублей: {duplicates}</span>}</p>
    {hasMarks && !selection && !serverSelection && !shared && <div className="view-task-mark-actions"><small>Отметки только в этом просмотре.</small>
      <button type="button" className="view-task-reload" onClick={() => setMarked(new Set())}>Снять отметки</button>
    </div>}
    {notice && <p className="view-task-feedback" role="alert">{notice}</p>}
    {invalidRange ? <p className="view-task-feedback" role="alert">Дата начала периода позже даты окончания.</p>
      : items.length === 0 ? <p className="view-task-feedback">{data.coverage.complete && (!activeOwner || !hasUnknownOwners) ? 'По этому фильтру задач нет.' : 'В снимке не найдено задач, подходящих под фильтр.'}</p>
      : grouped ? <div className="view-task-tree">{groups.map(groupNode)}</div> : <ul className="view-current-list">{items.map(({ task }) => row(task))}</ul>}
    <details className="view-task-coverage" open={coverage} onToggle={event => setCoverage(event.currentTarget.open)}>
      <summary>О снимке{(!data.coverage.complete || hasUnknownOwners) && ' · Список может быть неполным'}</summary>
      <p>Снимок <time dateTime={data.capturedAt}>{date.toLocaleString('ru-RU')}</time> · {shared ? 'Файлов в снимке' : 'Файлов проверено'}: {data.coverage.files}</p>
      {shared && <p>Снимок зафиксирован на указанную дату. За свежим списком обратитесь к отправителю.</p>}
      {hasUnknownOwners && <p>Фильтр по человеку учитывает только подтверждённые назначения.</p>}
      {data.coverage.notes.length > 0 ? <ul>{data.coverage.notes.map((note, index) => <li key={index}>{note}</li>)}</ul>
        : !data.coverage.complete && <p>Не удалось подтвердить, что в снимок вошли все задачи.</p>}
    </details>
  </div>;
}
