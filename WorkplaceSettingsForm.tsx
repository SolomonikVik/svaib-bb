import { useEffect, useId, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { useRealtime, useRealtimeConnectionState, useRpc } from '@get-bb/plugin-sdk/app';
import { ImageModelPicker, OpenRouterImageSettings } from './OpenRouterImageSettings';
import { WORKPLACE_SETTINGS_CHANGED, type workplaceSettingsRpc, type WorkplaceSettingsDisplay, type WorkplaceSettingsPatch, type WorkplaceSettingsView } from './workplace-settings-contract';
import './workplace-settings.css';

export function useWorkplaceSettings(enabled = true) {
  const rpc = useRpc<typeof workplaceSettingsRpc>();
  const connection = useRealtimeConnectionState();
  const serial = useRef(0);
  const [view, setView] = useState<WorkplaceSettingsDisplay>();
  const [error, setError] = useState('');
  const [attempt, setAttempt] = useState(0);
  useRealtime(WORKPLACE_SETTINGS_CHANGED, () => { if (enabled) setAttempt(value => value + 1); });
  useEffect(() => {
    if (!enabled) return;
    const call = ++serial.current;
    rpc.call('workplaceSettings', null).then(result => {
      if (call === serial.current) { setView(result); setError(''); }
    }).catch(() => {
      if (call === serial.current) setError('Не удалось загрузить настройки svaib.');
    });
    return () => { if (serial.current === call) serial.current++; };
  }, [rpc, enabled, attempt, connection]);
  function replace(next: WorkplaceSettingsView) {
    serial.current++;
    setView(next); setError('');
    // Re-read after the write response in case another window changed a setting meanwhile.
    setAttempt(value => value + 1);
  }
  return { view, error, replace, refresh: () => setAttempt(value => value + 1) };
}

function SettingsGroup({ title, children }: { title: string; children: ReactNode }) {
  const id = useId();
  return <section className="svb-settings-group" aria-labelledby={id}>
    <h3 id={id}>{title}</h3>
    <div className="svb-settings-box">{children}</div>
  </section>;
}

function SwitchRow({ label, hint, checked, onChange }: { label: string; hint?: string; checked: boolean; onChange: (value: boolean) => void }) {
  const labelId = useId();
  const hintId = useId();
  return <label className="svb-settings-row">
    <span className="svb-settings-copy"><span id={labelId}>{label}</span>{hint && <small id={hintId}>{hint}</small>}</span>
    <input className="svb-settings-switch" type="checkbox" role="switch" aria-labelledby={labelId} aria-describedby={hint ? hintId : undefined}
      checked={checked} onChange={event => onChange(event.currentTarget.checked)} />
  </label>;
}

function ValueRow({ label, value, hint, kind, save }: { label: string; value: string; hint?: string; kind?: 'number' | 'text' | 'password'; save: (value: string) => Promise<boolean> }) {
  const [draft, setDraft] = useState(value);
  const id = useId();
  const hintId = useId();
  const secret = kind === 'password';
  async function submit(event: FormEvent) {
    event.preventDefault();
    if (draft.trim() === value) return;
    if (await save(draft.trim()) && secret) setDraft('');
  }
  return <form className="svb-settings-row svb-settings-value" onSubmit={event => { void submit(event); }}>
    <div className="svb-settings-copy">
      <label htmlFor={id}>{label}</label>{hint && <small id={hintId}>{hint}</small>}
    </div>
    <div className="svb-settings-control">
      <input id={id} type={kind ?? 'text'} min={kind === 'number' ? 1 : undefined} step={kind === 'number' ? 1 : undefined}
        required={kind === 'number' || secret} maxLength={kind !== 'number' ? 4096 : undefined}
        aria-describedby={hint ? hintId : undefined} autoComplete={secret ? 'new-password' : 'off'} spellCheck={false}
        value={draft} onChange={event => setDraft(event.currentTarget.value)} />
      <button type="submit" disabled={draft.trim() === value}>Сохранить</button>
    </div>
  </form>;
}

function MediaKey({ present, save }: { present: boolean; save: (patch: WorkplaceSettingsPatch) => Promise<boolean> }) {
  const [action, setAction] = useState<'replace' | 'remove'>();
  async function replace(value: string) {
    const saved = await save({ openRouterApiKey: value });
    if (saved) setAction(undefined);
    return saved;
  }
  if (!present || action === 'replace') return <>
    <ValueRow kind="password" label={present ? 'Новый ключ API OpenRouter' : 'Ключ API OpenRouter'}
      value="" hint="Один ключ для диктовки и изображений. Доступ Pi настраивается отдельно в мастере агента."
      save={replace} />
    {present && <button className="svb-settings-inline-action" type="button" onClick={() => setAction(undefined)}>Отмена</button>}
  </>;
  return <div className="svb-settings-row">
    <span className="svb-settings-copy">
      <span>Ключ API OpenRouter сохранён</span>
      <small>{action === 'remove' ? 'Без ключа диктовка и изображения через OpenRouter перестанут работать.' : 'Один ключ для диктовки и изображений. Доступ Pi настраивается отдельно.'}</small>
    </span>
    <div className="svb-settings-control">
      {action === 'remove' ? <>
        <button type="button" onClick={() => { void save({ openRouterApiKey: null }).then(saved => { if (saved) setAction(undefined); }); }}>Подтвердить удаление</button>
        <button type="button" onClick={() => setAction(undefined)}>Отмена</button>
      </> : <>
        <button type="button" onClick={() => setAction('replace')}>Заменить</button>
        <button type="button" onClick={() => setAction('remove')}>Убрать ключ</button>
      </>}
    </div>
  </div>;
}

export function WorkplaceSettingsForm() {
  const rpc = useRpc<typeof workplaceSettingsRpc>();
  const state = useWorkplaceSettings();
  const locked = useRef(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [saved, setSaved] = useState(false);
  const view = state.view;
  if (!view) return <div className="svb svb-workplace-settings">
    {state.error ? <><p role="alert">{state.error}</p><button type="button" onClick={state.refresh}>Повторить</button></> : <p role="status">Загружаю настройки svaib…</p>}
  </div>;
  if (view.kind === 'native') return <>
    {view.upgradeReady && <p className="svb svb-settings-upgrade-note">Чтобы открыть новую форму, перезагрузи плагин. Сохранённые значения перенесены.</p>}
    <OpenRouterImageSettings />
  </>;
  async function save(patch: WorkplaceSettingsPatch) {
    if (locked.current) return false;
    locked.current = true;
    setSaving(true); setError(''); setSaved(false);
    try {
      state.replace(await rpc.call('updateWorkplaceSettings', patch));
      setSaved(true);
      return true;
    } catch (cause) { setError(cause instanceof Error ? cause.message : 'Не удалось сохранить настройку.'); return false; }
    finally { locked.current = false; setSaving(false); }
  }
  return <fieldset className="svb svb-workplace-settings" aria-label="Настройки svaib" disabled={saving}>
    {view.shortListSupported && <SettingsGroup title="Список тредов">
      <SwitchRow label="Короткий список тредов" checked={view.projectThreadListEnabled}
        hint="Показывает последние треды в каждом проекте. Остальные можно раскрыть."
        onChange={value => { void save({ projectThreadListEnabled: value }); }} />
      {view.projectThreadListEnabled && <ValueRow key={view.projectThreadLimit} label="Тредов на проект" kind="number" value={String(view.projectThreadLimit)} save={value => save({ projectThreadLimit: Number(value) })} />}
    </SettingsGroup>}
    <SettingsGroup title="Диктовка и изображения">
      <SwitchRow label="Диктовка через OpenRouter" checked={view.openRouterTranscription}
        hint="После добавления ключа меняет голосовой сервис всего BB. При отключении возвращается прежний доступный сервис."
        onChange={value => { void save({ openRouterTranscription: value }); }} />
      <SwitchRow label="Генерация изображений через OpenRouter" checked={view.openRouterImages}
        hint="Позволяет агенту создавать изображения и прикладывать их к разговору."
        onChange={value => { void save({ openRouterImages: value }); }} />
      {(view.openRouterTranscription || view.openRouterImages) && <MediaKey present={view.hasOpenRouterKey} save={save} />}
      {view.openRouterImages && view.hasOpenRouterKey && <ImageModelPicker withinForm />}
    </SettingsGroup>
    <details className="svb-settings-extra">
      <summary>Дополнительно <small>Обновления, разрешения и локальная конфигурация</small></summary>
      <SettingsGroup title="Обновления">
        <SwitchRow label="Обновлять пакет svaib для агентов" checked={view.autoUpdateHarness}
          onChange={value => { void save({ autoUpdateHarness: value }); }} />
        {view.pluginAutoUpdateSupported && <SwitchRow label="Обновлять плагин рабочего места" checked={view.autoUpdateWorkplace}
          onChange={value => { void save({ autoUpdateWorkplace: value }); }} />}
      </SettingsGroup>
      <SettingsGroup title="Разрешения">
        <SwitchRow label="Принимать хуки svaib в Codex" checked={view.autoTrustCodexHooks}
          hint="BB автоматически подтверждает хуки установленного пакета svaib."
          onChange={value => { void save({ autoTrustCodexHooks: value }); }} />
        <SwitchRow label="Сохранять доверие Pi к папкам компаний" checked={view.autoTrustPiWorkspaces}
          hint="Распространяется на подключённые папки и их расширения."
          onChange={value => { void save({ autoTrustPiWorkspaces: value }); }} />
      </SettingsGroup>
      <SettingsGroup title="Локальная конфигурация">
        <ValueRow key={view.configPath} label="Путь к описанию пространств" value={view.configPath}
          hint="Абсолютный путь на компьютере BB. Оставь пустым, если локальное описание не используется."
          save={value => save({ configPath: value })} />
      </SettingsGroup>
    </details>
    <p role="status" className="svb-settings-status">{saving ? 'Сохраняю…' : saved ? 'Сохранено.' : ''}</p>
    {(error || state.error) && <p role="alert" className="svb-settings-error">{error || state.error}</p>}
  </fieldset>;
}
