import { useCallback, useEffect, useRef } from 'react';
import { experimental_useAppPanel, useRealtime, useRpc } from '@get-bb/plugin-sdk/app';
import type { viewRpcContract } from './view-module';

const viewTab = { id: 'svaib-view', context: { kind: 'thread' as const }, availability: 'action' as const };

/** Keep agent-requested opening on the View tab, without a composer control. */
export function useViewPresentation({ threadId }: { threadId: string }) {
  const panel = experimental_useAppPanel();
  const rpc = useRpc<typeof viewRpcContract>();
  const handled = useRef<string | null>(null);
  const present = useCallback((requestId: string) => {
    if (handled.current === requestId) return;
    handled.current = requestId;
    let opened = false;
    try { opened = panel.openTab({ tab: viewTab }); } catch { /* host refused */ }
    void rpc.call('view.presented', { threadId, requestId, opened }).catch(() => {});
  }, [panel, rpc, threadId]);
  useRealtime('view-open-requested', payload => {
    const request = payload as { threadId?: unknown; requestId?: unknown } | null;
    if (request?.threadId === threadId && typeof request.requestId === 'string') present(request.requestId);
  });
  useEffect(() => {
    let alive = true;
    void rpc.call('view.presentation', { threadId }).then(({ requestId }) => { if (alive && requestId) present(requestId); }).catch(() => {});
    return () => { alive = false; };
  }, [rpc, threadId, present]);
  return true;
}
