import { UrlLink } from '@get-bb/plugin-sdk/app';

const providers = {
  kimi: { label: 'Ключ Kimi Code', prefix: 'sk-kimi-', link: 'Открыть консоль Kimi Code', url: 'https://www.kimi.ai/code/console' },
  openrouter: { label: 'Ключ OpenRouter', prefix: 'sk-or-v1-', link: 'Открыть ключи OpenRouter', url: 'https://openrouter.ai/settings/keys' },
};

export function ModelKeyForm({ provider, pending, onSave, onCancel }: {
  provider: keyof typeof providers;
  pending: boolean;
  onSave: (key: string) => void;
  onCancel?: () => void;
}) {
  const { label, prefix, link, url } = providers[provider];
  return <form onSubmit={event => {
    event.preventDefault();
    const form = event.currentTarget;
    const key = new FormData(form).get('apiKey');
    form.reset();
    if (typeof key === 'string') onSave(key.trim());
  }}>
    <label>{label}
      <input name="apiKey" type="password" autoComplete="off" spellCheck={false} required maxLength={512}
        pattern={prefix + '[A-Za-z0-9_\\x2d]+'} disabled={pending} />
    </label>
    <UrlLink className="svb-kimi-link" href={url}>{link}</UrlLink>
    <div className="svb-kimi-actions">
      <button className="svb-primary-button" type="submit" disabled={pending}>{onCancel ? 'Сохранить новый ключ' : 'Сохранить доступ'}</button>
      {onCancel && <button className="svb-text-button" type="button" disabled={pending} onClick={onCancel}>Отмена</button>}
    </div>
  </form>;
}
