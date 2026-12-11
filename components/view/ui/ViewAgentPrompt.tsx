import { useState } from 'react';

export function watchViewInstruction(viewId: string, companyId?: string, tasks = false) {
  if (!companyId) return undefined;
  const selector = JSON.stringify({ company_id: companyId, id: viewId });
  return 'Наблюдай за изменениями этого View в текущем запросе. Работай через моё подключение MCP svaib. ' +
    'Прочитай снимок через view_get' + (tasks ? ' и отметки через view_task_selection' : '') + ' с аргументами ' + selector + '. ' +
    'Затем вызывай view_events с теми же аргументами, after равным cursor из view_get (дальше бери cursor из каждого ответа), ' +
    'timeoutMs: 25000' + (tasks ? ' и includeTaskSelection: true' : '') + '. При истечении курсора перечитай снимок. ' +
    'Сообщай, что изменилось. Ничего не меняй без моей просьбы. Остановись по моей просьбе, при потере доступа или по окончании запроса.';
}

export function ViewAgentPrompt({ prompt }: { prompt: string }) {
  const [copyStatus, setCopyStatus] = useState('');
  return <details className="view-agent-prompt">
    <summary>Подключить агента к View</summary>
    <p>Передай запрос любому своему агенту, подключённому к svaib. Он будет читать изменения, пока выполняет запрос.</p>
    <textarea aria-label="Запрос для наблюдения за View" readOnly value={prompt} onFocus={event => event.currentTarget.select()} />
    <button type="button" className="view-secondary" onClick={() => { void Promise.resolve().then(() => navigator.clipboard.writeText(prompt))
      .then(() => setCopyStatus('Запрос скопирован.'), () => setCopyStatus('Скопируй запрос из поля.')); }}>Скопировать запрос</button>
    {copyStatus && <p role="status">{copyStatus}</p>}
  </details>;
}
