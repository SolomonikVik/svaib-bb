import { type KeyboardEvent, useEffect, useId, useRef, useState } from 'react';
import { useRealtime, useRealtimeConnectionState, useRpc, useSettings } from '@get-bb/plugin-sdk/app';
import type { ImageCatalogView, openRouterImageRpc } from './openrouter-image-catalog';

export function OpenRouterImageSettings() {
  const { values } = useSettings();
  return values?.openRouterImages === true ? <ImageModelSection /> : null;
}

function ImageModelSection() {
  const rpc = useRpc<typeof openRouterImageRpc>();
  const connection = useRealtimeConnectionState();
  const [attempt, setAttempt] = useState(0);
  const [key, setKey] = useState<'checking' | 'present' | 'missing' | 'error'>('checking');
  useRealtime('openrouter-media-key-changed', () => setAttempt(value => value + 1));
  useEffect(() => {
    let active = true;
    rpc.call('openRouterMediaHasKey', null).then(present => {
      if (active) setKey(present ? 'present' : 'missing');
    }).catch(() => {
      if (active) setKey('error');
    });
    return () => { active = false; };
  }, [rpc, attempt, connection]);
  return <div className="svb svb-image-settings-section">
    <h3>Модель изображений OpenRouter</h3>
    {key === 'present' ? <>
      <p>Агент может выбрать другую модель для одного запроса.</p>
      <ImageModelPicker />
    </> : key === 'missing' ? <p>Добавь ключ API OpenRouter в настройках выше, чтобы выбрать модель.</p>
      : key === 'error' ? <div className="svb svb-plugin-settings-card svb-image-settings">
        <p role="alert">Не удалось проверить, сохранён ли ключ OpenRouter.</p>
        <button className="svb-text-button" type="button" onClick={() => setAttempt(value => value + 1)}>Повторить</button>
      </div> : <p role="status">Проверяю, сохранён ли ключ OpenRouter…</p>}
  </div>;
}

export function ImageModelPicker({ withinForm = false }: { withinForm?: boolean }) {
  const rpc = useRpc<typeof openRouterImageRpc>();
  const [view, setView] = useState<ImageCatalogView>();
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [activeIndex, setActiveIndex] = useState(-1);
  const [attempt, setAttempt] = useState(0);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const labelId = useId();
  const valueId = useId();
  const resultsId = useId();
  const trigger = useRef<HTMLButtonElement>(null);
  const searchInput = useRef<HTMLInputElement>(null);
  const activeOption = useRef<HTMLLIElement>(null);
  const search = query.trim().toLowerCase();
  const matches = view?.models.filter(model => `${model.name} ${model.id}`.toLowerCase().includes(search)) ?? [];

  useEffect(() => {
    let active = true;
    rpc.call('openRouterImageCatalog', null).then(next => {
      if (active) setView(next);
    }).catch(() => {
      if (active) setError('Не удалось загрузить настройки генерации.');
    });
    return () => { active = false; };
  }, [rpc, attempt]);
  useEffect(() => { if (open) searchInput.current?.focus(); }, [open]);
  useEffect(() => { if (open) activeOption.current?.scrollIntoView?.({ block: 'nearest' }); }, [open, activeIndex]);

  function closePicker(restoreFocus = false) {
    setOpen(false);
    if (restoreFocus) trigger.current?.focus();
  }

  function openPicker() {
    if (!view || saving) return;
    setQuery('');
    setActiveIndex(Math.max(0, view.models.findIndex(model => model.id === view.model)));
    setOpen(true);
  }

  async function chooseModel(id: string) {
    if (!view || saving) return;
    closePicker(true);
    if (id === view.model) return;
    setSaving(true);
    setError('');
    try {
      const saved = await rpc.call('openRouterImageSetDefault', { id });
      setView(current => current && { ...current, model: saved.id });
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Не удалось сохранить модель.');
    } finally {
      setSaving(false);
    }
  }

  function onSearchKey(event: KeyboardEvent<HTMLInputElement>) {
    if (event.nativeEvent.isComposing) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      closePicker(true);
    } else if (event.key === 'Enter') {
      event.preventDefault();
      const match = matches[activeIndex];
      if (match) void chooseModel(match.id);
    } else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      if (matches.length) setActiveIndex(index => Math.max(0, Math.min(matches.length - 1, index + (event.key === 'ArrowDown' ? 1 : -1))));
    }
  }

  const style = withinForm ? 'svb svb-image-settings' : 'svb svb-plugin-settings-card svb-image-settings';
  if (!view) return <div className={style}>
    <p role={error ? 'alert' : 'status'}>{error || 'Загружаю каталог OpenRouter…'}</p>
    {error && <button className="svb-text-button" type="button" onClick={() => {
      setError('');
      setAttempt(value => value + 1);
    }}>Повторить</button>}
  </div>;

  const current = view.models.find(model => model.id === view.model);
  const activeId = matches[activeIndex] ? `${resultsId}-${activeIndex}` : undefined;
  return <div className={style}>
    <div className="svb-plugin-settings-row">
      <span id={labelId}>Модель генерации по умолчанию</span>
      <div className="svb-image-picker" onBlur={event => {
        if (open && !event.currentTarget.contains(event.relatedTarget)) closePicker();
      }}>
        <button ref={trigger} type="button" className="svb-image-picker-trigger" aria-expanded={open}
          aria-labelledby={`${labelId} ${valueId}`} aria-controls={open ? `${resultsId}-panel` : undefined}
          aria-disabled={saving || undefined} aria-busy={saving || undefined}
          onClick={() => open ? closePicker(true) : openPicker()}>
          <span id={valueId}>{current?.name ?? view.model}</span>
          <svg aria-hidden="true" viewBox="0 0 16 16" width="16" height="16"><path d="m4 6 4 4 4-4" fill="none" stroke="currentColor" strokeWidth="1.5" /></svg>
        </button>
        {open && <div id={`${resultsId}-panel`} className="svb-image-picker-panel">
          <input ref={searchInput} type="search" role="combobox" aria-label="Поиск модели" placeholder="Название или ID модели"
            aria-controls={resultsId} aria-expanded="true" aria-autocomplete="list" aria-activedescendant={activeId}
            value={query} onChange={event => { setQuery(event.target.value); setActiveIndex(0); }} onKeyDown={onSearchKey} />
          <ul id={resultsId} role="listbox" aria-label="Модели OpenRouter">
            {matches.map((model, index) => <li key={model.id} id={`${resultsId}-${index}`} role="option"
              ref={index === activeIndex ? activeOption : undefined} aria-selected={model.id === view.model}
              data-highlighted={index === activeIndex || undefined}
              onMouseDown={event => event.preventDefault()} onClick={() => { void chooseModel(model.id); }}>
              <span>{model.name}</span>{model.id === view.model && <span aria-hidden="true">✓</span>}
            </li>)}
          </ul>
          {!matches.length && <p role="status">Модели по этому запросу не найдены.</p>}
        </div>}
      </div>
    </div>
    {view.status !== 'live' && <p role="status">{view.status === 'cached'
      ? 'Каталог OpenRouter временно недоступен. Показан последний загруженный список.'
      : 'Каталог OpenRouter временно недоступен. Показаны встроенные модели.'}</p>}
    {!current && <p role="status">Выбранная модель недоступна в текущем списке.</p>}
    {error && <p role="alert">{error}</p>}
  </div>;
}
