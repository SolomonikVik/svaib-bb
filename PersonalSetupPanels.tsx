import { useBbNavigate } from '@get-bb/plugin-sdk/app';

export function PluginSetupLink() {
  // The oldest supported BB has settings sections but no SDK navigation to them.
  const navigate = useBbNavigate() as ReturnType<typeof useBbNavigate> & { experimental_toSettings?: () => void };
  if (!navigate.experimental_toSettings) return <p className="svaib-account-note svaib-account-technical-note">
    Подготовка компьютера и подключение моделей — в BB → Настройки → Установленные плагины → svaib · рабочее место.
  </p>;
  return <div className="svaib-account-setup-link">
    <p className="svaib-account-note">Подготовка компьютера и подключение моделей находятся в настройках плагина.</p>
    <button type="button" className="svaib-account-button" onClick={() => navigate.experimental_toSettings?.()}>Открыть настройки плагина</button>
  </div>;
}
