import { useMemo, useState } from 'react';
import * as appSdk from '@get-bb/plugin-sdk/app';
import {
  experimental_Icon as Icon,
  experimental_ThreadActionsContextMenu as ThreadContextMenu, experimental_ThreadActionsMenu as ThreadMenu,
  experimental_ThreadStatusGlyph as StatusGlyph, experimental_useSidebarThreads as useSidebarThreads,
  experimental_useSidebarThreadSplit as useThreadSplit, useBbNavigate, useSettings,
  useSidebarThreadDraft, useSidebarThreadRowStatus,
} from '@get-bb/plugin-sdk/app';
import type { PluginSidebarThread, PluginThreadListProps } from '@get-bb/plugin-sdk/app';
import { DEFAULT_PROJECT_THREAD_LIMIT } from './project-thread-limit';
import { useWorkplaceSettings } from './WorkplaceSettingsForm';
import './project-thread-list.css';

// BB 0.48's build shim does not export this helper. Remove the optional lookup when dropping 0.48.
const resolveThreadStatus: typeof appSdk.experimental_resolveThreadStatus = Reflect.get(appSdk, 'experimental_resolveThreadStatus');
export const hasProjectThreadList = typeof resolveThreadStatus === 'function';

const unreadPlural = new Intl.PluralRules('ru');

function unreadLabel(count: number) {
  return count + (unreadPlural.select(count) === 'one' ? ' непрочитанный' : ' непрочитанных');
}

function ThreadRow({ thread, active, onNavigate }: {
  thread: PluginSidebarThread; active: boolean; onNavigate: () => void;
}) {
  const navigate = useBbNavigate();
  const { splitProps } = useThreadSplit(thread.id);
  const { hasUnsubmittedDraft } = useSidebarThreadDraft(thread.id);
  const rowStatus = useSidebarThreadRowStatus(thread.id);
  const status = resolveThreadStatus({ thread, hiddenThreads: [], hasUnsubmittedDraft, rowStatus });
  const showNativeStatus = status.indicator !== 'unread-success' || status.rowStatus !== null;
  const target = { ...thread, environment: thread.environment?.id
    ? { id: thread.environment.id, path: thread.environment.path } : null };
  return <ThreadContextMenu thread={target}>
    <div className="svb-thread-row" data-current={active || undefined} data-unread={thread.isUnread || undefined}>
      <a {...splitProps} href={thread.href} title={thread.displayTitle} aria-current={active ? 'page' : undefined}
        data-sidebar-thread-id={thread.id} data-sidebar-thread-shortcut-target=""
        onClick={event => {
          if (event.defaultPrevented || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
          event.preventDefault();
          navigate.toThread(thread.id);
          onNavigate();
        }}>
        <span className="svb-thread-title">{thread.displayTitle}</span>
        {thread.isUnread && <span className="svb-unread-dot" role="img" aria-label="Непрочитанный тред" />}
        {showNativeStatus && <StatusGlyph indicator={status.indicator} rowStatus={status.rowStatus} size="compact" />}
      </a>
      <ThreadMenu thread={target} trigger={props => <button {...props} className={`svb-thread-tool ${props.className ?? ''}`}
        aria-label={props['aria-label'] ?? `Действия: ${thread.displayTitle}`}><Icon name="Ellipsis" /></button>} />
    </div>
  </ThreadContextMenu>;
}

function ThreadGroup({ name, projectId, threads, limit, activeThreadId, onNavigate }: {
  name: string; projectId?: string; threads: readonly PluginSidebarThread[]; limit: number;
  activeThreadId: string | null; onNavigate: () => void;
}) {
  const navigate = useBbNavigate();
  const [view, setView] = useState<'closed' | 'compact' | 'all'>('compact');
  const open = view !== 'closed';
  const showAll = view === 'all';
  const hiddenCount = Math.max(0, threads.length - limit);
  const moreLabel = `Показать ещё ${hiddenCount}`;
  const foldedThreads = open ? threads.slice(limit) : threads;
  const unread = showAll ? 0 : foldedThreads.filter(thread => thread.isUnread).length;
  return <section aria-label={name}>
    <div className="svb-thread-group">
      <button className="svb-thread-heading" aria-expanded={open}
        aria-label={!open && unread > 0 ? name + ', ' + unreadLabel(unread) : undefined}
        onClick={() => setView(open ? 'closed' : 'compact')}>
        <Icon name={open ? 'ChevronDown' : 'ChevronRight'} /><span className="svb-thread-group-name">{name}</span>
        {!open && unread > 0 && <span className="svb-thread-count" title={unreadLabel(unread)} aria-hidden="true">
          <span className="svb-unread-dot" />{unread}
        </span>}
      </button>
      {projectId && <button className="svb-thread-tool" aria-label={`Новый тред: ${name}`}
        onClick={() => { navigate.toCompose({ projectId, focusPrompt: true }); onNavigate(); }}><Icon name="Plus" /></button>}
    </div>
    {open && <>
      {(showAll ? threads : threads.slice(0, limit)).map(thread => <ThreadRow key={thread.id}
        thread={thread} active={thread.id === activeThreadId} onNavigate={onNavigate} />)}
      {hiddenCount > 0 && <button className="svb-thread-more" aria-expanded={showAll}
        aria-label={unread > 0 ? moreLabel + ', ' + unreadLabel(unread) : undefined}
        onClick={() => setView(showAll ? 'compact' : 'all')}>
        <span>{showAll ? 'Свернуть список' : moreLabel}</span>
        {unread > 0 && <span className="svb-thread-more-unread" title={unreadLabel(unread)} aria-hidden="true">
          ({unread}<span className="svb-unread-dot" />)
        </span>}
      </button>}
    </>}
  </section>;
}

function lastActivity(thread: PluginSidebarThread) {
  return Math.max(thread.updatedAt, thread.latestAttentionAt, thread.createdAt);
}

export function ProjectThreadList({ activeThreadId, onNavigate }: PluginThreadListProps) {
  const { status, threads, projects } = useSidebarThreads();
  const { values } = useSettings();
  const preferences = useWorkplaceSettings(values?.projectThreadLimit === undefined).view;
  const value = preferences?.kind === 'custom' ? preferences.projectThreadLimit : values?.projectThreadLimit;
  const limit = typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : DEFAULT_PROJECT_THREAD_LIMIT;
  const { byProject, pinned } = useMemo(() => {
    const byProject = new Map<string, PluginSidebarThread[]>();
    const pinned: PluginSidebarThread[] = [];
    const visible = threads.filter(thread => !thread.isHidden && !thread.isArchived);
    visible.sort((a, b) => lastActivity(b) - lastActivity(a) || a.id.localeCompare(b.id));
    for (const thread of visible) {
      if (thread.isPinned) {
        pinned.push(thread);
      } else {
        const group = byProject.get(thread.projectId);
        if (group) group.push(thread);
        else byProject.set(thread.projectId, [thread]);
      }
    }
    pinned.sort((a, b) => {
      if (a.pinSortKey === b.pinSortKey) return (a.pinnedAt ?? 0) - (b.pinnedAt ?? 0);
      if (a.pinSortKey === null) return 1;
      if (b.pinSortKey === null) return -1;
      return a.pinSortKey < b.pinSortKey ? -1 : 1;
    });
    return { byProject, pinned };
  }, [threads]);
  if (status === 'loading') return <p className="svb-thread-feedback">Загружаю треды…</p>;
  if (status === 'error') return <p className="svb-thread-feedback" role="alert">Не удалось загрузить список тредов.</p>;
  return <div className="svb-project-threads">
    {pinned.length > 0 && <ThreadGroup name="Закреплённые" threads={pinned} limit={pinned.length}
      activeThreadId={activeThreadId} onNavigate={onNavigate} />}
    {projects.map(project => <ThreadGroup key={project.id} name={project.name} projectId={project.id}
      threads={byProject.get(project.id) ?? []} limit={limit} activeThreadId={activeThreadId} onNavigate={onNavigate} />)}
  </div>;
}
