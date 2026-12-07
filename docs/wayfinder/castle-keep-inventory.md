# castle-keep — инвентаризация (W12b)

Источник: `~/projects/castle-keep` (npm `castle-keep`, github.com/den-kozlov/castle-keep), прочитано 2026-12-07. Это спецификация поведения, которое Workbay должен сохранить или осознанно заменить. Расхождения в конце документа разрешены в карте (D7, D8, D13, D14) — см. `map.md`.

## Что это на самом деле

Не TUI, а оркестратор поверх Sandcastle 0.12: бесконечный луп по готовым тикетам, 4 роли агентов, абстракция трекеров, плагины с гейтами и хуками, Ink-TUI как одно из представлений. Сам castle-keep разрабатывается castle-keep'ом (dogfooding через `.sandcastle/run/`).

## Луп (одна итерация)

1. **Poll** — `source.listReady()`: готовые тикеты без открытых блокеров. `changeKey` на тикет; если набор не изменился с прошлой холостой итерации — не планировать. Без работы — backoff 1 мин → ×2 → до 60 мин. `--batch N` — фиксированное число итераций.
2. **Plan** — агент-планировщик (дешёвая модель) получает JSON готовых тикетов, строит граф зависимостей (нужный код, пересекающиеся файлы, решения/API) и выдаёт `<plan>` только с незаблокированными. Ветка детерминированная: `sandcastle/issue-<id>` — повторное планирование продолжает прогресс на ветке. `maxPlannerFailures` (3).
3. **Implement** — по агенту на тикет, в своём worktree, `parallelism` (3) воркеров. До 100 проходов на тикет; проход без сигнала = ещё проход на той же ветке. Сигналы: `<promise>COMPLETE</promise>` или `<needs-human>…</needs-human>` + `<promise>NEEDS-HUMAN</promise>`.
4. **Review** — агент-ревьюер на той же ветке (тот же sandbox, 1 проход): прогоняет `gates`, улучшает читаемость без смены поведения, проверяет проставленные критерии приёмки, выносит вердикт `<architecture>sound|blocked</architecture>` + `<architecture-note>`. `blocked` → код не трогает, комментарий в тикет, ветка остаётся человеку.
5. **Merge** — агент-мерджер: `git merge --no-ff` каждой ветки в base, конфликты разрешает сам, гейты один раз в конце, чинит провал отдельным коммитом. Ветки `NEEDS-HUMAN` мержатся, но тикет не закрывается. Уже слитые ветки (после hard stop) распознаются по git, не по файлу состояния.
6. **Close** — castle-keep (не агент) закрывает слитые тикеты, удаляет ветки, `handToHuman` для `needs-human`/`blocked` с причиной в комментарии.

Гейты плагинов спрашиваются перед каждым шагом (`poll|plan|implement|review|merge|periodic`); закрытый гейт держит шаг до `until` или минуту.

## Стоп и возобновление

Soft stop (агенты дорабатывают, merge идёт, выход), hard stop (abort без merge, worktree и ветки остаются, следующий ран подхватывает). Preflight: чистый working tree, токен в `.env`, `gh` залогинен, нет другого рана (lock), чекаут не в середине merge/rebase.

## Абстракция трекера (`src/source.mts`)

Состояния: `ready | needs-human | needs-triage | done`. `Task { id, title, body, labels, parent?, blockers[], comments[], changeKey }`. Интерфейс: хост — `listReady`, `handToHuman(id, reason)`, `close(id)`; агент — `view`, `comment`, `edit(body)`, `create({title, body, state?, parent?, followUpOf?})`, `block(id, blocker)`; плюс `env[]`, `preflight()`.

- **github**: через `gh`. Ярлыки `ready-for-agent` / `ready-for-human` / `needs-triage` (переименовываемые). **Sub-issue = parent (PRD), issue dependencies = блокеры** — уже используются нативные связи GitHub. Закрытый = done.
- **beads**: через `bd`; `parent-child` = parent, открытые `blocks` = блокеры, ярлыки `needs-human`/`needs-triage`, closed = done.
- **local_md**: файл на тикет с frontmatter (`status`, `labels`, `parent`, `blocked_by`), комментарии под маркером.
- **memory**: для тестов.

**Агенты ходят в трекер только через CLI `castle-keep task <view|comment|edit|create|block|needs-human>`** — промпты не знают трекер.

## Конфиг (`.sandcastle/config.json`, zod)

Данные, не код. Читается перед каждым poll/итерацией, hot reload почти всего; битый файл — последнее хорошее чтение. TUI редактирует его формой, построенной из zod-схем модулей.

- `source`, `sandbox`, `plugins[]`: `{ module, ...settings }`.
- `roles`: `planner | implementer | reviewer | merger` → `{ agent, model, effort? }`. Рабочий пример Дениса: planner haiku, implementer opus/low, reviewer opus/medium, merger haiku.
- `prompts` (4 пути), `gates[]` (команды проверки), `env`, `copyToWorktree[]`.
- `baseBranch`, `remote`, `parallelism` 3, `commandTimeoutMs` 30 мин, `idleTimeoutSeconds`, `maxPlannerFailures` 3, `batchIterations` 10.
- `hooks`: `host.|sandbox.|*.` × `worktreeBuildup | worktreeTeardown | preflight | periodic | afterMerge`; скрипт `.ts/.mts/.mjs/.sh` или shell; env `CASTLE_KEEP_WORKTREE/TASK/ROLE`.

## Плагины (`src/plugin.mts`)

Объект с необязательными частями: `env`, `hooks`, `preflight`, `tasks` (periodic), `listeners` (`onAgentStart`), `preStart(input)` → меняет `model/effort/idleTimeout/env` и ставит `note` на строку агента, `lifecycle` (`iterationStart | branchReady | mergeDone | iterationEnd | runEnd`), `gate.check(step)`, `header()` → метры/бейджи, `requires: { source }`.

- **claude-limits**: читает окна 5h/7d через usage API по OAuth-токену (fallback — probe через CLI, парсинг rate-limit события); гейт закрывается при 5h ≥ 90 % / 7d ≥ 95 % до `resetsAt` + запас; метры в хедере. API-key — лимитов нет.
- **jev**: через OpenRouter спрашивает «справится ли дешёвая модель», при P ≥ 0.9 подменяет модель implementer'а. **Это и есть «выбор модели по типу задачи»** — по оценке сложности, не по ярлыку.
- **github-pr**: PR на ветку тикета + зеркальная ветка `sandcastle/main` как запись diff.
- **trail/graft**: запрещает `grep` по исходникам, направляет в индекс кода.
- **orca**: показывает worktree и логи на доске Orca.

## Протокол агентов (из промптов)

- Implementer: читает тикет + parent + блокеры через CLI; TDD; гейты перед коммитом; Conventional Commits с `Refs #id`; **тикает критерии приёмки** только с доказательством и пишет последний комментарий с доказательствами; всё, что остаётся людям/агентам — **follow-up тикет** (`--follow-up-of`, state `needs-human|ready|needs-triage`, `block` при зависимости), не комментарий; состояние тикета не меняет.
- Reviewer: сначала архитектура (блокирует только за форму, не правит её), потом улучшения, корректность, стандарты из `CODING_STANDARDS.md`; перепроверяет тики критериев, снимает недоказанные.
- Merger: см. луп. Никто не пушит и не деплоит.

## События и UI (`src/events.mts`)

`RunEvent`: `phase`, `wait`, `header`, `agent-queued/start/activity/commits/context/end`, `agent-note`, `stop`. `reduce()` → `RunState` со строками агентов (роль, тикет, модель, контекст в токенах, коммиты, активность). `tabTitle()` для заголовка терминала. Логи: `.sandcastle/logs/<run>/<iteration>/<branch>-<role>.log`, `latest` симлинк, prune.

## Зависимость от Sandcastle

Глубокая: `createSandbox({branch, sandbox, hooks, copyToWorktree})` создаёт worktree; `sandbox.run({agent, promptFile, promptArgs, completionSignal, maxIterations, logging, signal})` гоняет проходы агента; синтаксис промптов `{{KEY}}` и `` !`cmd` ``; провайдеры песочниц; `AgentProvider` для claude-code (модель, effort, settings-блоки, парсинг usage из stream-json). При отказе от Sandcastle (D2) всё это переписывается в `AgentRunner`/`SandboxProvider`.

## Что переносится в Workbay как есть

Луп с планировщиком и детерминированными ветками; роли и сигналы; `TaskSource` + CLI для агентов; протокол критериев приёмки и follow-up; `handToHuman` с причиной; claude-limits как гейт; backoff и `changeKey`; soft/hard stop с возобновлением по git; preflight; события `RunEvent` как основа API демона; хуки `worktreeBuildup/teardown/afterMerge` → `prepare`-хук D8.

## Что проектно-специфично / необязательно

github-pr (зеркало), orca, trail, jev (нужен OpenRouter), `copyToWorktree`, конкретные гейты и модели.

## Расхождения с решениями карты (разрешены 2026-12-07)

1. **Конфиг TS ↔ JSON.** Решено D7: всё TypeScript с watch-перезагрузкой; форма настроек из UI не переносится.
2. **Merge оркестратором ↔ мерджер-агент.** Решено D8: мерджер-агент как в castle-keep.
3. **Роли planner и reviewer.** Решено D13: переносятся обе; роли и порядок — часть шаблона воркфлоу.
4. **Plugin API.** Решено D14: `preStart`, `lifecycle`, `header`; `gate.check` не переносится, лимиты — в ядре `AgentRunner` (D12).
5. **Выбор модели.** Решено D13: и по ярлыку (конфиг), и по сложности (jev как плагин).
6. **Review-стадия.** AFK-ревьюер сохраняется; D9 отменял только ревью оператором.
