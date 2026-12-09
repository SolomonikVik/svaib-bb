import { AgentSetup } from './AgentSetup';
import { useUserPreferences } from './UserPreferences';

export function PersonalModelSetup(props: { settings?: boolean; accountId?: string | null }) {
  const snapshot = useUserPreferences()?.snapshot;
  const owner = props.accountId === undefined ? snapshot?.accountId : props.accountId;
  const panels = owner && snapshot?.accountId === owner ? snapshot.preferences.panels : null;
  if (!props.settings && owner !== null && !panels?.kimi && !panels?.piOpenRouter && !panels?.runtime) return null;
  return <AgentSetup key={owner ?? 'guest'} />;
}
