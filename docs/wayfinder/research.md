# Research: W5, W19, W20, W15 (2026-12-07)

AFK-исследование по четырём тикетам карты. Источники — официальная документация Claude Code, скиллы Матта Покока (raw GitHub), Node.js docs, jiti docs, разборы GitHub API в чужих issue-трекерах. Итоги зафиксированы в `map.md` как D15–D18.

## W5 — Связи в GitHub (sub-issues, dependencies, wayfinder)

**Что даёт `gh` одним вызовом.** `gh issue view N --json subIssues,subIssuesSummary,parent,blockedBy,blocking` возвращает прямых детей, родителя и обе стороны зависимостей. gh запрашивает `subIssues(first:100)` и `blockedBy/blocking(first:50)` — это и есть лимиты GitHub (100 детей на родителя, 50 на тип зависимости), так что списки не режутся. Порядок детей — ручной порядок родителя (drag), меняется REST-эндпоинтом reprioritize. Фильтра по состоянию у sub-issues нет — закрытые приходят всегда, фильтровать на клиенте.

**Готовность.** `issue_dependencies_summary.blocked_by` считает только открытые блокеры: 0 = можно брать. `gh issue view --json blockedBy` включает закрытые — отфильтровывать. GitHub не навязывает порядок исполнения — его обеспечивает оркестратор (castle-keep это уже делает).

**Запись.** gh 2.94+: `gh issue create --parent / --blocked-by`, `gh issue edit --add-sub-issue / --add-blocked-by`. Старше — `gh api` с database ID (не number и не node ID). Без фич — конвенция `Part of #N` / `Blocked by: #N` в начале тела. Вложенность — до 8 уровней.

**Дерево целиком (для W8).** Три вложенных `subIssues(first:100)` упираются в лимит 500k узлов GraphQL; два уровня с `blockedBy` помещаются в один запрос (~52 points). Глубже — по уровню за запрос через `nodes(ids:)`. GraphQL — 5000 points/час; опрос двухуровневого дерева каждые 30 с лимит превысит → опрашивать по событиям/`changeKey`, держать запросы одноуровневыми, кэшировать. `gh issue list --label` — поиск с кэпом 1000, несколько `--label` = AND, есть квалификатор `-is:blocked`; `parent-issue:`/`has:sub-issues` ненадёжны. Отсутствие фичи — не пустой результат, а ошибка (`Unknown JSON field` у старого gh, HTTP 410 при выключенных issues) — обрабатывать явно.

**Wayfinding operations (шаблон setup-matt-pocock-skills для GitHub).** Карта — issue с ярлыком `wayfinder:map`, тело: Notes / Decisions-so-far / Fog. Дети — обычные issues, прикреплённые как sub-issues карты (без sub-issues — task list в теле карты + `Part of #map`); ярлыки `wayfinder:<research|prototype|grilling|task>`. Блокировки — нативные dependencies. Frontier: открытые дети карты без открытых блокеров и без assignee, первый в порядке карты. Claim: `gh issue edit <n> --add-assignee @me` — первая запись сессии. Resolve: комментарий с ответом, `gh issue close`, строка в Decisions-so-far карты.

**Вывод для Workbay.** Дерево = иерархия parent/sub-issues + рёбра blocked-by; wayfinder-карты в неё ложатся без спецобработки (ярлык `wayfinder:map` + дети). `TaskSource.listAll()` (W6): дешёвый `gh issue list --json number,title,labels,state,assignees,updatedAt` для состояния + ленивая подгрузка связей по `gh issue view --json …` или один двухуровневый GraphQL на проект при изменении `changeKey`. Подсостояние «claimed» = assignee.

## W19 — Хуки Claude Code как источник событий и страховок

**События.** Три каденции: per session (`SessionStart`, `SessionEnd`), per turn (`UserPromptSubmit`, `Stop`, `StopFailure`), per tool call (`PreToolUse`, `PostToolUse`). Для Workbay важны:
- **`Stop`** — срабатывает сразу, когда Claude закончил отвечать (не при прерывании пользователем). Вход содержит `last_assistant_message`, `stop_hook_active`, `background_tasks`, `session_crons` — последние два отличают «сессия ждёт человека» от «ждёт фоновую задачу». **Это основной сигнал «PTY-сессия ждёт ввода» для D6** — а не `Notification/idle_prompt`, который приходит лишь через ~60 с тишины и только если ничего не крутится в фоне.
- **`UserPromptSubmit`** — оператор что-то ввёл → снять флаг «ждёт ввода».
- **`Notification`** с матчерами `permission_prompt` (~6 с после запроса разрешения), `idle_prompt`, `agent_needs_input`, `agent_completed`, `quota_auto_resume_*` — вторичные сигналы; хуки Notification не блокируют, их код выхода игнорируется.
- **`PreToolUse`** — граница worktree (D9): ответ `hookSpecificOutput.permissionDecision: "deny"` с `permissionDecisionReason`; поле `if` в синтаксисе permission-rules фильтрует без скрипта: `"Bash(git push*)"`, `"Edit(**/src/**)"`; Bash-паттерны проверяются по каждой подкоманде, включая `$()`. Exit 2 тоже блокирует.
- **`StopFailure`** — турн упал по ошибке API (`error`, в т.ч. rate limit) → сбой в inbox / лимиты.
- `SessionStart` (матчеры `startup|resume|clear|compact|fork`, выход `additionalContext`, `sessionTitle`), `SessionEnd` (`reason`), `WorktreeCreate`/`WorktreeRemove` (Claude Code умеет сам создавать worktree через хук, который возвращает путь), `ConfigChange`, `InstructionsLoaded`.

**Вход хука.** JSON на stdin: `session_id`, `prompt_id`, `transcript_path`, `cwd`, `permission_mode` (в т.ч. `bypassPermissions`), `hook_event_name`, `tool_name`/`tool_input`/`tool_use_id`, `agent_id`/`agent_type` внутри субагентов. `session_id` — ключ для привязки сессии к тикету в демоне (W10).

**Инжект без поломки хуков проекта.** Хуки **сливаются** по уровням: user → project → local → managed + плагины + frontmatter скиллов; одинаковый обработчик из разных файлов выполняется один раз. Workbay может подать свои хуки через `--settings '<json>'` (flagSettings: перекрывают user/project/local, но хуки именно добавляются, не заменяют — на это даже жалуются в issue #11392) или через `--plugin-dir` с `hooks/hooks.json`. Хуки проекта при этом работают. Оговорка: `disableAllHooks` у проекта отключит и наши.

**HTTP-хуки.** `type: "http"` — вход POST'ится JSON'ом на URL, заголовки с `$VAR` только из `allowedEnvVars`, ответ — та же схема, что у command-хуков; non-2xx = неблокирующая ошибка, `onFailure: "block"` делает блокирующей. **Демон может принимать хуки напрямую по HTTP, без скриптов на диске** — лучший вариант. Managed-настройки могут ограничить `allowedHttpHookUrls`.

**Async.** `async: true` — не блокирует; `asyncRewake: true` — будит Claude по exit 2 (Workbay может «разбудить» сессию ответом из inbox).

**Agent SDK (AFK).** Хуки работают и в `-p`, и в SDK; SDK даёт callback-хуки в процессе (таймаут колбэка блокирует вызов инструмента); `systemMessage` приходит как `SDKInformationalMessage`. Для `AgentRunner` это значит: граница worktree, лимиты и структурный вопрос — без HTTP, прямо в коде.

**Вывод.** `AgentAdapter` (HITL): запуск `claude` с `--settings` (HTTP-хуки на демон: `Stop`, `UserPromptSubmit`, `PreToolUse` c `if`, `StopFailure`, `SessionStart/End`) + эвристика PTY как fallback. `AgentRunner` (AFK): те же правила как SDK-колбэки. Один модуль «правила хуков», две доставки.

## W20 — Загрузка `.workbay/workflow.ts` демоном

**Варианты исполнения TS.**
- **Node native type stripping** — с 22.18 включено без флага: TS-синтаксис заменяется пробелами, типы не проверяются; **tsconfig игнорируется** (нет `paths`, нет даунлевела), расширения в импортах обязательны (`./x.ts`), enum/parameter properties требуют `--experimental-transform-types`. Node ≥ 22 у castle-keep уже требование.
- **jiti** — `createJiti(import.meta.url, { moduleCache: false })` переисполняет модуль при каждом `jiti.import()` → **hot reload без cache-busting и утечек**; `fsCache` для скорости; `tsconfigPaths`, `alias`, `virtualModules` (можно подсунуть `@workbay/sdk` без установки в проект). Это закрывает главную проблему native `import()`: ESM-кэш модулей не сбрасывается.
- **tsx** — `node --import tsx`, полный TS; для перезагрузки те же проблемы с ESM-кэшем, что у native.

**Рекомендация.** Загружать `workflow.ts` через jiti с `moduleCache: false` **в отдельном worker/child-процессе** демона: (1) ошибка в воркфлоу одного проекта не роняет демон, (2) перезагрузка = убить и поднять воркер, никакого состояния модуля не остаётся, (3) код проекта не делит процесс с демоном (доверие). Результат `defineWorkflow()` сериализуемая часть (стадии, display, настройки) уходит в демон; функции (`stateOf`, `priority`, `transition`, хуки плагинов) вызываются по RPC в воркере. Валидация — zod-схема в `defineWorkflow`, ошибки с путём поля → inbox/статус проекта «конфиг сломан, работает последняя хорошая версия» (как у castle-keep). Watch — `fs.watch` на `.workbay/` с дебаунсом. Pin SDK-пакета Workbay в `package.json` проекта, чтобы типы были в IDE.

## W15 — Зависимость от скиллов Матта Покока

**Установка и версии.** `claude plugin install mattpocock-skills@claude-plugins-official` или `npx skills add mattpocock/skills --skill=…`; `/wayfinder` тянет `research`, `prototype`, `grilling`, `domain-modeling`. `setup-matt-pocock-skills` пишет `docs/agents/issue-tracker.md` (из шаблона GitHub/GitLab/local-md), `docs/agents/triage-labels.md` (пять канонических ролей `needs-triage`, `needs-info`, `ready-for-agent`, `ready-for-human`, `wontfix` → реальные ярлыки), `docs/agents/domain.md`, и блок `## Agent skills` в CLAUDE.md/AGENTS.md. После обновления скиллов Матт рекомендует перезапускать setup. Всё хранится в репо → **Workbay может проверять наличие и содержимое этих файлов в preflight** и сверять ярлыки с воркфлоу.

**Вызов.** `/triage` строгого синтаксиса аргумента не имеет — естественный язык («Let's look at #42», «Move #42 to ready-for-agent»); без цели показывает очередь внимания. Значит `action.command` в воркфлоу — произвольная строка промпта, а не только слеш-команда.

**Agent brief.** Фиксированные секции: Category, Summary, Current behavior, Desired behavior, Key interfaces, Acceptance criteria (чеклист конкретных проверяемых пунктов, например «команда X возвращает Y»), Out of scope. Отдельной секции Verification нет — её роль играют Acceptance criteria. Скилл триажа читает конфиг трекера, ярлыки, AGENT-BRIEF.md, GLOSSARY/ADR, `.out-of-scope/`; **механизма «добавь в бриф секцию из моего репо» нет**.

**Как получить Verification (D10) без форка.** Три пути, по убыванию мягкости: (1) считать Acceptance criteria планом проверки — они уже обязаны быть проверяемыми, а implement-prompt castle-keep уже требует тикать их с доказательствами; оркестратор парсит чеклист; (2) инструкция в CLAUDE.md проекта в блоке Agent skills («каждый agent brief содержит `## Verification`: уровень (cargo test / fleet-run / prod) и метрики») — модель её видит в любой сессии триажа, хотя скилл об этом не знает; это ставит `workbay init`; (3) форк скилла — не нужен. Рекомендация: (1)+(2); флаг «нет плана проверки» = нет ни Verification, ни проверяемых критериев.

**Риск.** Скиллы меняются (grilling поглотил batch-grill-me, loop-me экспериментален); Workbay зависит только от ярлыков, формата брифа (чеклист) и соглашений wayfinder (`wayfinder:map`, sub-issues) — всё это зафиксировано в `docs/agents/*.md` репо, а не в скиллах, что и есть точка стабильности.
