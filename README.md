# svaib · рабочее место

## Version 0.15.6

- В настройках генерации через OpenRouter можно выбрать модель из каталога с поиском. По умолчанию используется GPT Image 2.6 Sunburst. Агент может выбрать другую модель и поддерживаемое качество для одного вызова, не меняя настройку.

## Version 0.15.3

В карточке «Pi + Kimi» снова можно заменить сохранённый мастером ключ, если Pi использует встроенные настройки Kimi. При замене сохраняются настройки моделей и других подключений.

## Version 0.15.0

- Единый мастер настройки агента помогает подготовить компьютер, выбрать Claude Code + Kimi, Pi + Kimi или Pi + OpenRouter Auto и установить пакет svaib. Если Pi не установлен, его можно установить в мастере. В каждой карточке можно заменить ключ, не настраивая модели заново.
- В Pi + OpenRouter Auto уровни Low, Medium и High в чате выбирают ценовой уровень маршрутизации. Чтобы применить настройки, откройте карточку и явно выберите Auto и глубину рассуждения в разговоре. Обновление само не меняет выбранную модель в старых разговорах. Другие подключения сохраняются.
- В настройках плагина можно включить короткий список тредов. По умолчанию остаётся штатный список BB. Короткий показывает семь последних тредов на проект, выделяет непрочитанные и позволяет развернуть историю отдельно для каждого проекта.
- Новый и сохранённый «Конструктор пространства» запускаются как задача по структуре выбранной компании. Дерево точнее распознаёт объекты управления в папках с русскими названиями. Подтверждение дерева не меняет файлы само по себе.
- Для Pi можно разрешить работу в папке компании без повторного запроса доверия. Настройка выключена по умолчанию и применяется только к выбранной папке.
- При переходе со старого запуска Pi, настроенного svaib, мастер возвращает BB к штатному Pi. Прежний профиль остаётся на диске. Собственные настройки запуска мастер не подменяет.
- В управляемом рабочем месте поддержан вход в кабинет из браузера. Обычный вход в локальном BB не требует новой настройки.
- Обновлено отображаемое имя плагина — **svaib · рабочее место**. Адрес установки не меняется.

## Version 0.14.0

- В настройках плагина можно включить его автообновление. Оно доступно для установки из npm на стабильном BB 0.50.0 и новее и выключено по умолчанию. Плагин проверяет обновления раз в полчаса, если нет активных агентских сессий. BB использует сохранённый npm-источник и ставит только проверенную версию. Сам BB и Harness не обновляются.
- После повторной настройки Pi + OpenRouter в карточке из моделей OpenRouter остаётся один Auto с тремя уровнями стоимости. Доступные модели других провайдеров и действующая модель по умолчанию сохраняются, если она остаётся в списке. Обновление плагина не меняет профиль Pi само.
- npm-пакеты задают минимальные версии BB и SDK. Готовые сборки по-прежнему привязаны к проверенным версиям. На других версиях BB может понадобиться локальная пересборка.

## Version 0.13.0

- В «Доступе к моделям» появился мастер Pi + OpenRouter Auto с тремя уровнями стоимости. Настройки Kimi сохраняются.
- «Мои задачи» открываются из «Проектов», а «Конструктор пространства» — со сводки компании. В задачах можно открыть исходный файл или тот же View в браузере. Конструктор открывает сохранённое дерево или предлагает редактируемый запрос агенту.
- Когда проверка обновления Harness пропущена, отметка подготовки сохраняется. Параллельные завершения разговоров не запускают повторную проверку.
- BB устанавливает готовый npm-пакет под свою версию SDK. Пересборка на компьютере не нужна.

При включённой настройке «Автоматически принимать хуки svaib в Codex» плагин проверяет их при старте и каждые пять минут. После установки новой версии Harness следующий успешный запуск проверки одобряет изменившиеся хуки в профиле основного компьютера. Обновление Harness и открытие разговора для этого не требуются.

В настройках установленного плагина **svaib · рабочее место** можно отдельно включить «Транскрибация через OpenRouter» и «Генерация изображений через OpenRouter». Обе настройки по умолчанию выключены. Введи «Ключ API OpenRouter» в защищённое поле плагина. Без ключа запросы в OpenRouter не отправляются.

Для диктовки BB переключается на Whisper и при выключении галочки возвращает прежний голосовой сервис. BB может обновлять статус микрофона до 10 секунд. Если отключаешь весь плагин, сначала сними эту галочку. Генерация использует GPT Image 2.6 Flare и сохраняет PNG как вложение проекта. Если открытый разговор не видит инструмент после включения, открой новый. Провайдер диалога, заголовки и сообщения коммитов не меняются.

## Version 0.12.2

- После перехода на каркас 5.0 документы компании открываются из сохранённых профилей BB. Плагин находит новые пути автоматически, не меняя профиль или документы.
- Каталог конструктора View использует тот же шаблон вводной, что и серверный View 5.0.

## Version 0.12.1

- Из кабинета убрана постоянная кнопка «Продолжить настройку пространства компании». Выбор рабочей папки остаётся доступен.

## Version 0.12.0

Кабинет и агент используют единый каталог этапов. После создания пространства владелец видит следующие шаги по синхронизации и доступу команды. Каркас 5.0 с русскими именами папок входит в Harness 0.16.0. Harness устанавливается из официального репозитория и обновляется отдельно от BB.

## Version 0.11.0

- Представления View открываются одним объектом в BB и браузере, с проверкой доступа.
- Показатели компании переиспользуют общую публикацию; запросы обновления объединяются, последний успешный снимок сохраняется при ошибке.
- Личный выбор показателей и периода сохраняется при новых данных; доступны ссылка и обсуждение выбранного показателя.
- Инструменты и API Screen заменены View без старых алиасов; комплект обновляется согласованно с gateway.

Для перехода на View нужен согласованный комплект: BB-плагин **0.11.0**, Harness **0.15.0** и gateway MCP **0.6.0**. Минимум BB Desktop — **0.48.1**, Plugin SDK — **>=0.6.104 <0.7**. Прежние Screen-инструменты с этим комплектом несовместимы.

Connect the svaib account and work with the management-space structure in BB Desktop. Requires BB 0.48.1 or later with compatible Plugin SDK 0.6.104 or later in the 0.6 line. A Codex, Claude Code or Pi model connection and a svaib account are configured separately.

## Version 0.10.1

- Исправлена проверка ответа Kimi через Pi: мастер использует поддерживаемый режим разрешений и сверяет модель с фактически завершённым запросом BB.
- После холодной установки мастер дожидается готовности штатного Pi и каталога моделей, включая запоздалое обнаружение CLI на Windows ARM.
- Готовый ответ больше не отклоняется, если BB уже завершил ход, но ещё сохраняет события или текст. Это ожидание проверено также для CC+Kimi.

В комплекте остаётся Harness **0.14.1**. Установка, загрузка расширения и сохранение контекста при пересоздании модельного профиля проверены на Linux, Windows x64/ARM64 и macOS Intel/ARM64 с BB 0.48.1/0.49.0. В CI используется тестовая модель; настоящий Kimi проверен на Linux. Новые интерактивные OAuth, Desktop UI/UAC и macOS 11 остаются отдельной приёмкой.

## Version 0.10.0

- Кабинет собран в одном порядке: аккаунт, начало работы, компании, настройки. Можно выбрать стартовый экран, порядок вкладок и видимость временных панелей.
- Вид график/таблица и показ плана сохраняются отдельно для каждого показателя и аккаунта.
- После подтверждения native MCP в браузере BB сам продолжает проверку подключения в исходном разговоре. Сообщение «готово» не требуется; завершение входа проверяется настоящим MCP-вызовом.
- Для Pi подготавливается независимая копия методологического пакета с проверенными зависимостями. Обновление прежней локальной регистрации сохраняет ограничения ресурсов и поддерживает откат; совпадающий путь не удаляется.

В комплект входит Harness **0.14.1** с исправленным выбором помощника для работы со своим профилем. Работающий штатный Harness обновляется независимо. Живые OAuth на всех харнесах, полный Windows Desktop/UAC и клиентский macOS остаются отдельной приёмкой.

## Version 0.9.0

- «Подготовка компьютера» доступна в настройках до первого ответа модели. Установка и ремонт запускаются явно.
- Свежие безопасные проверки учитывают выбранные компьютер, провайдер и действие. Старая ошибка не блокирует исправленный вручную запуск; открытие настроек, reload и повтор сообщения не разрешают установку.
- Проверка Kimi относится только к текущей попытке и поколению ключа. Старый чат не возобновляется после reload; ошибки уборки не блокируют готовность. Неподтверждённая остановка видна до следующего явного повтора.
- Собственные профили, регистрации и credentials можно восстановить с сохранением действующих входов и пользовательских настроек. Чужие данные и регистрации защищены.
- Конфликтующие установщики сериализованы. Отмена и аварийное завершение worker сохраняют блокировку, если остановка installer не подтверждена. Crash внутри короткого claim требует технического восстановления; безопасная проверка и независимо готовый запуск остаются доступны.
- Pi проверяется по фактически выбранному launcher, включая пользовательские command/args. Явная подготовка создаёт собственный `python3` launcher также на POSIX.
- Одна подписка diagnostics маршрутизирует события к текущему мастеру без повторного логирования.

Harness остаётся **0.14.0**. Code review пройден в проверенном объёме; реальный Windows E2E, UAC, Desktop UI, macOS и живой ответ Kimi/Pi остаются открытой приёмкой. Этот выпуск не подтверждает исправление неатрибутированного Windows-отказа обычного чата.

## Version 0.8.2

Исправлена проверка BB CLI на Windows: подготовка больше не пытается запустить JavaScript-файл `BB_CLI` как исполняемый файл. Используется штатный launcher BB, а при его отсутствии — проверенный Node.js.

После обновления повтори `bb svaib-workplace runtime prepare --retry`, затем запуск разговора или проверку Kimi. Готовая подготовка передаёт агенту PATH с обёрткой `python3` для хуков. В комплекте остаётся Harness 0.14.0.

## Version 0.8.1

На Mac и Linux после ошибки ручной подготовки сохраняется фактическая платформа: проверка Windows больше не блокирует отправку сообщения.

На Windows ошибка подготовки по-прежнему останавливает запуск модели.

## Version 0.8.0

На Windows плагин перед запуском модели проверяет Python, Git Bash, Node.js, npm и BB на компьютере исполнения и устанавливает недостающее. Работающие компоненты и входы сохраняются. После отказа или отмены повтор запускается явно; переносимый Node остаётся отдельным выбором.

В комплект входит Harness 0.14.0: общие хуки Codex, Claude Code и Pi передают карту, профиль и цели при соответствующих событиях. Pi использует подготовленный контекст в запросе модели. Исправлены запуск Windows `.cmd` и регистрация Python-хуков для PowerShell. Подключение svaib продолжается в текущем разговоре, когда MCP уже доступен; точная версия Codex не требуется, поддержка его API проверяется отдельно.

Полный путь нового пользователя в Windows Desktop, подтверждение и отказ UAC, новый production OAuth и macOS11 остаются отдельными проверками приёмки. Native CI и изолированные проверки процессов этих результатов не подтверждают.

## Version 0.7.0

При настройке Kimi можно выбрать Claude Code или Pi. Путь Pi использует существующие штатную установку и профиль, сохраняет рабочие подключения и других провайдеров и позволяет установить недостающий Pi через BB. Плановый перезапуск BB не требуется. По явному выбору доступен отдельный управляемый запасной путь со своей средой исполнения и требованиями к перезапуску.

Подключение svaib продолжается в текущем разговоре, если в нём доступны инструменты MCP. Штатная смена папки BB сохраняет поручение и проверенную компанию после проверки выбранной папки. Существующие аккаунты, выбор модели и разрешения сохраняются. В комплект входит Harness 0.13.0 с обновлёнными контекстом профиля, структурой сотрудников и справками подключения.

Новый маршрут проверен в изолированных средах исполнения с тестовыми учётными данными. Настоящий ответ Kimi в полном новом процессе настройки и клиентские Windows/macOS остаются отдельными проверками приёмки.

## Version 0.6.2

Kimi setup now allows up to 15 minutes for npm installation, reports download and installation progress, and verifies Node, the adapter and Claude Code before activating a new runtime. Interrupted or damaged owned runtimes can be reinstalled without replacing the API key. Installation is staged with rollback and serialized across workers. Each Node download has a five-minute limit.

Managed Kimi through Claude Code keeps the default main agent and hides the Agent picker. Internal helpers remain available for delegation; model, reasoning and permission choices are preserved. Existing generated profiles migrate without replacing keys or reinstalling the model runtime. The bundled Harness remains 0.12.0.

## Version 0.6.1

Fixes Kimi through Claude Code setup after installing Claude plugins. Generated profiles now retain `enabledPlugins` and `extraKnownMarketplaces` during migration and model-catalog updates, including when Claude has reordered the JSON. Changes to managed Kimi settings still block an update. Keys and plugin settings are preserved; generic setup errors no longer assume a network problem. The bundled Harness remains 0.12.0, and the pinned model runtime is unchanged.

## Version 0.6.0

The metrics page now shows the shared server Screen dashboard, with a saved binding, first fill and a native discussion composer that preserves the selected metric and period. BB and the browser use the same renderer and server document; old local snapshots are not uploaded automatically.

The bundled Harness is **0.12.0**. The common payload includes the Pi adapter; BB preserves an existing Pi provider, model and permissions. The complete Pi account/company/folder/Screen flow remains a separate live acceptance check. One verified npm package supports BB 0.48.1 and 0.49.0: BB 0.48.1 uses the SDK104 bundles directly, while a newer SDK may trigger BB's own backend rebuild. Existing settings and the working model and account connections are preserved. The full flow on a real macOS 11 device and with production OAuth and company metrics remains a separate acceptance check.

## Version 0.5.7

Restores installation on BB 0.48.1, including account-specific Kimi context limits, automatic model catalog updates and setup diagnostics. After an owned Kimi profile changes, a harmless generation marker in its ACP registration invalidates both model caches; newer BB keeps its explicit fresh-read request. Existing registration fields, keys, conversation models and the bundled Harness 0.11.0 are preserved.

## Version 0.5.6

Kimi setup reads the models, context limits and supported reasoning effort available to your API key. It refreshes the catalog during setup, after a key change and daily. New models appear automatically; existing conversations and the profile default are preserved. Confirmed 1M models use the larger window; a failed catalog request keeps the last model list with conservative limits.

Setup and updates now write structured diagnostics to `bb plugin logs svaib-workplace`. The log records stages, durations and failure categories without keys, filesystem paths or response contents. Interrupted key changes cannot reuse an old verification reply or leave the new key with the previous 1M limit.

The bundled Harness remains 0.11.0. The pinned Claude Code runtime is unchanged; runtime upgrades are separate from model-catalog refreshes. Updating generated settings affects new conversations. The full flow on an actual Plus/Moderato subscription and every desktop platform remains a separate acceptance check.

## Version 0.5.5

The Kimi setup card now opens the international Kimi Code console at https://www.kimi.ai/code/console. The bundled Harness remains 0.11.0.

## Version 0.5.4

The bundled Harness is 0.11.0. It fills a missing company from the current workspace while preserving an explicit choice, and no longer keeps company selection in conversation history. The shared guide to Claude and ChatGPT access has been updated. BB and native Harness installations continue to update independently.

## Version 0.5.2

Onboarding instructions are shorter and use the current Kimi setup card. The bundled Harness is 0.10.1. BB and Harness update independently: the current and two previous minor lines of each are supported. A version difference does not interrupt work or require reinstalling or signing in again. Existing official native installations and newer prepared method packages are preserved; missing features are handled for the specific action.

## Version 0.5.1

Fixes installation from Git: the SDK process module used by the Kimi host is included in production dependencies. Setup behavior and the shared Harness payload are unchanged.

## Version 0.5.0

Kimi setup continues automatically after you enter an API key. Open the [Kimi Code console](https://www.kimi.ai/code/console), choose “Create API key” and paste the key into the setup card. The plugin prepares the components, configures access, sends a short verification request and removes its own test conversation after a successful reply.

The card shows the current stage and elapsed time, refreshes automatically and restores saved progress after navigation or restart. The configured computer is selected automatically. Failed checks have an explicit retry; key replacement rejects replies from the previous key.

If a suitable Node.js 22+ with npm is unavailable, the plugin downloads a private portable runtime from nodejs.org and verifies its SHA256. It does not require an administrator or a global Node installation. Manual installation remains a fallback when automatic preparation fails. A separate Kimi Code subscription and API key are required; access to models depends on the plan.

The model picker now follows the agent's native ACP catalog: K3.1 Pro, K3.1 Pro Highspeed, K3, K3 256K, K2.8 Preview and K2.7 Code Highspeed. Reasoning effort is selectable where supported. Highspeed models consume more quota. Existing generated profiles are upgraded without replacing keys or reinstalling the adapter; modified or unrelated profiles are preserved. Reopen the setup card from plugin settings to check the connection again.

Client scenario cards can also open a configured web link.

The shared Harness 0.10.0 payload is unchanged. One package serves Codex and Claude Code; updating its native installation remains a separate checked step.

This is an early access release. The local test build was manually checked in the existing Linux BB. Host installation and setup-card tests ran on Windows x64/ARM64 and macOS Intel/Apple Silicon. The complete fresh-user flow inside BB on each desktop platform remains a separate acceptance step.

## Installation

Вставьте `npm:bb-plugin-svaib-workplace` без номера версии в диалог **Install from source** в BB. Для выпусков с матрицей BB выбирает готовый пакет под свой SDK. Поддерживается последняя стабильная patch-версия каждой из трёх линий BB. Старые npm-версии с общим диапазоном SDK могут запускать локальную пересборку. Правила выбора версий описаны в [порядке публикации npm](NPM_PUBLISHING.md).

Установите `https://github.com/SolomonikVik/svaib-bb` через BB Settings → Installed plugins → Install from source. Пакет находится в корне репозитория. BB использует встроенные npm и инструменты сборки; пользователю не нужно устанавливать npm или распаковывать архив. Обычный Git URL отслеживает ветку по умолчанию; неизменяемые теги семантических версий позволяют явно задать отслеживаемый диапазон.

Для установки агентом из npm:

```sh
bb plugin install npm:bb-plugin-svaib-workplace
```

Harness для Codex, Claude Code и Pi устанавливается штатным менеджером выбранного агента из [официального репозитория svaib-plugin](https://github.com/SolomonikVik/svaib-plugin). Для его хуков нужен Python 3.10 или новее. Уже подключённый Harness обновляется отдельно от BB.
