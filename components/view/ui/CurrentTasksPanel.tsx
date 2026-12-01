import { useEffect, useId, useMemo, useState } from 'react';
import { projectTasks, taskBranchChoices, taskDateText, taskStatuses, type CurrentTasks, type LocalTaskLink, type LocalTaskLinks, type TaskDeadlineMode, type TaskGroup, type TaskSort, type TaskSource, type TaskStatus } from '../src/current-tasks';
import './current-tasks.css';

export type OpenTaskSource = (source: TaskSource) => boolean;
const statusLabel: Record<TaskStatus, string> = { open: 'Открыта', 'in-progress': 'В работе', waiting: 'Ожидает', blocked: 'Заблокирована' };

export function CurrentTasksPanel({ data, openSource, localTaskLinks, onReload, shareUrl, shared = false }: { data: CurrentTasks; openSource?: OpenTaskSource; localTaskLinks?: LocalTaskLinks; onReload: () => void; shareUrl?: string; shared?: boolean }) {
  const [owner, setOwner] = useState<string | null>(data.initialOwnerId ?? null);
  const [grouped, setGrouped] = useState(data.grouped);
  const [deduplicate, setDeduplicate] = useState(data.deduplicate);
  const [branch, setBranch] = useState('');
  const [status, setStatus] = useState<TaskStatus | ''>('');
  const [deadline, setDeadline] = useState<TaskDeadlineMode>('any');
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const [notice, setNotice] = useState('');
  const [sharing, setSharing] = useState(false);
  const [copyStatus, setCopyStatus] = useState('');
  const [marked, setMarked] = useState<Set<string>>(() => new Set());
  const [sort, setSort] = useState<TaskSort>('source');
  const selectId = useId();
  useEffect(() => setOwner(data.initialOwnerId ?? null), [data.initialOwnerId]);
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
    return <li key={task.id}>
      <label className="view-task-mark">
        <input type="checkbox" checked={checked} ref={element => { if (element) element.indeterminate = mixed; }}
          onChange={event => {
            const value = event.target.checked;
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
    return <details key={group.id} className="view-task-group"><summary><span>{group.label}</span>{' '}<span className="view-task-count">{group.count}</span></summary>
      <div className="view-task-branch">
        {group.items.length > 0 && <ul className="view-current-list">{group.items.map(row)}</ul>}
        {group.children.map(groupNode)}
      </div>
    </details>;
  }
  const date = new Date(data.capturedAt);
  return <div className="view-current-tasks">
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
        <label><input type="checkbox" checked={deduplicate} onChange={event => setDeduplicate(event.target.checked)} /> Схлопывать дубли</label>
      </div>
      <div className="view-task-actions">
        <button type="button" className="view-task-reload" title="Перечитать сохранённый снимок. Исходники обновляет агент." onClick={onReload}>Перечитать снимок</button>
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
    {hasMarks && <div className="view-task-mark-actions"><small>Отметки только в этом просмотре.</small>
      <button type="button" className="view-task-reload" onClick={() => setMarked(new Set())}>Снять отметки</button>
    </div>}
    {notice && <p className="view-task-feedback" role="alert">{notice}</p>}
    {invalidRange ? <p className="view-task-feedback" role="alert">Дата начала периода позже даты окончания.</p>
      : items.length === 0 ? <p className="view-task-feedback">{data.coverage.complete && (!activeOwner || !hasUnknownOwners) ? 'По этому фильтру задач нет.' : 'В снимке не найдено задач, подходящих под фильтр.'}</p>
      : grouped ? <div className="view-task-tree">{groups.map(groupNode)}</div> : <ul className="view-current-list">{items.map(({ task }) => row(task))}</ul>}
    <details className="view-task-coverage">
      <summary>О снимке{(!data.coverage.complete || hasUnknownOwners) && ' · Список может быть неполным'}</summary>
      <p>Снимок <time dateTime={data.capturedAt}>{date.toLocaleString('ru-RU')}</time> · {shared ? 'Файлов в снимке' : 'Файлов проверено'}: {data.coverage.files}</p>
      {shared && <p>Снимок зафиксирован на указанную дату. За свежим списком обратитесь к отправителю.</p>}
      {hasUnknownOwners && <p>Фильтр по человеку учитывает только подтверждённые назначения.</p>}
      {data.coverage.notes.length > 0 ? <ul>{data.coverage.notes.map((note, index) => <li key={index}>{note}</li>)}</ul>
        : !data.coverage.complete && <p>Не удалось подтвердить, что в снимок вошли все задачи.</p>}
    </details>
  </div>;
}
