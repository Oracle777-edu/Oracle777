# Деплой D1-миграции в прод (GitHub Pages + Cloudflare Worker + D1)

Живой сайт: `https://oracle777-edu.github.io/Oracle777/` (GitHub Pages, источник — ветка **`master`**, корень репозитория).
API: Cloudflare Worker `mlp-api` → `https://mlp-api.azizsamiev161.workers.dev` (константа `DEFAULT_D1_API_URL` в `client/d1-bridge.mjs`; субдомен workers.dev у аккаунта — `azizsamiev161`).
Хранилище: база D1 `mlp-students` (`database_id` в `wrangler.toml`).

## Что происходит с данными (главное)

Боевой реестр на старом хостинге **не перезаписывается и не удаляется** ни на одном шаге. Он остаётся
источником правды до тех пор, пока открыты старые вкладки, и служит сырьём для миграции:

| Проверено сейчас (только чтение) | Значение |
|---|---|
| Профилей в снимке старого реестра | **92** |
| Из них с Premium | 19 (в т.ч. бессрочный → `premium_lifetime=1`) |
| Из них с Mock | 1 |
| Суммарный XP | 764 (ненулевой XP у 2 профилей) |
| Записей в реестре грантов (`-grants`) | 17 |

Перенос в D1 (`shared/import-lib.mjs`) сохраняет: `xp`/`questions`/`correct`/`tests`, `germanCards`,
`fspTests`, `tasks`, уровень/звание/тир, `introSeen`, а также `premium_until`, `mock_until`,
`premium_lifetime`. Подарки Premium из реестра грантов доезжают отдельно: `GET /v1/me?syncGrants=1`
проверяет MLG2-подписи и обновляет профиль (тест CI «Гранты из TextDB -grants … подтягиваются в профиль»).

## Что уже проверено до деплоя

- `node ci/run-isolated-tests.mjs` → **41 passed, 0 failed** (синтетические данные, локальный workerd + локальная D1).
- Полная браузерная проверка (Chromium + workerd + настоящая локальная D1, `https://e2e.test`) → **33/33**, ошибок JS нет,
  реальных обращений к прежнему реестру — 0.
- Боевые бандлы `assets/index-v76.js`, `assets/patient3d-app-C2Eq-2jm.js`, `assets/redesign.js` не изменены
  (blob-хэши совпадают с предыдущим коммитом). Новые файлы — `index-v77.js`, `patient3d-app-d1.js`, они добавлены рядом.

## Нужны два доступа (их нет в этой песочнице)

1. **Cloudflare API Token** — права `D1:Edit`, `Workers Scripts:Edit`, `Account:Read` (аккаунт `cc54249d828df4d40a5ff536c6f1b935`).
2. **GitHub-токен** с записью в `Oracle777-edu/Oracle777` (`Contents: Read and write`), или обычный `git push` с вашей машины.

```bash
export CLOUDFLARE_API_TOKEN=...      # Cloudflare: My Profile → API Tokens
cd /home/user/site
```

## Порядок шагов (обязательно такой)

`scripts/deploy-production.mjs` сам читает `wrangler.toml`, `client/d1-bridge.mjs` и git, и не даёт сделать шаг не по порядку.

```bash
node scripts/deploy-production.mjs                    # 1) только проверки, ничего не пишет
node scripts/deploy-production.mjs --data    --yes    # 2) снимок → бэкап вне репо → схема + перенос 92 профилей в D1
node scripts/deploy-production.mjs --worker  --yes    # 3) wrangler deploy + /v1/health + legacy_bridge_enabled=1
node scripts/deploy-production.mjs --publish --yes    # 4) git push HEAD:master → Pages
node scripts/deploy-production.mjs --verify-only      # 5) сверка прода (health, лидерборд, какой бандл отдаёт Pages)
```

Или всё сразу: `node scripts/deploy-production.mjs --all --yes`.

Почему именно так:

1. **Данные раньше воркера.** `scripts/migrate-fresh.mjs` пишет в D1 напрямую через Cloudflare API, воркер для этого не нужен.
   Скрипт сначала делает **dry-run** (никогда не пишет в D1), сохраняет полный снимок в `~/mlp-prod-backups/<snapshot-id>/`
   с `sha256`, и только потом `--apply --promote`. Если сверка (`verification`, `leaderboardDiffCount`) не сходится — `--promote`
   не ставится и `--apply` завершается ошибкой, сайт не трогается.
2. **Воркер раньше сайта.** Пока Pages отдаёт `index-v76.js`, старый сайт работает как раньше. Если опубликовать сайт
   до живого `/v1/health`, новый мост уйдёт в 404 у всех студентов сразу.
3. **Флаг `legacy_bridge_enabled=1`** включает фоновый reconcile (cron `*/10`): правки, которые старые открытые вкладки
   ещё пишут в прежний реестр, перекладываются в D1. Держать включённым ≥7 дней. Мост пишет строго `реестр → D1`, обратного пути нет.
4. **Пуш в `master` = публикация.** Скрипт требует, чтобы `HEAD^` совпадал с `origin/master` (иначе не fast-forward),
   после push ждёт, пока Pages начнёт отдавать `index-v77.js` + `client/d1-bridge.mjs`, и проверяет
   `assets/index-v77.js`, `assets/d1-guard.js`, `client/d1-bridge.mjs`, `shared/core.mjs`, `sw.js` на 200.
   `assets/index-v76.js` остаётся доступным — у кэшированных вкладок есть путь назад.

## Шаг 0 (важный): публичные ключи админа

Воркер проверяет админ-действия (`MLA2` в `Authorization: Bearer`) по **`ADMIN_PUBLIC_KEY_SPKI`**, а если этого секрета
нет — по зашитому в код ключу `GRANT_PUBLIC_KEY` (`bN` из `shared/core.mjs`). Ваш же ключ админа подписывает запросы
в браузере и лежит только в `localStorage["ml-admin-grant-key"]`. Если он не тот, что зашит, то **сразу после
переключения админ-панель начнёт отдавать 401** `admin_auth_required` на блокировках, выдачах и отзыве Premium.

Проверьте до деплоя (приватная часть никуда не уходит, печатается только публичная):

```bash
node scripts/admin-public-key.mjs --ls-grant      # покажет готовый сниппет для DevTools Console в браузере админа
node scripts/admin-public-key.mjs grant-key.pem   # если PEM лежит файлом
```

Скрипт сверит отпечаток с зашитыми `premium` / `mock` / `grant` и, при расхождении, выдаст точную команду:

```bash
echo '<SPKI из вывода>' | wrangler secret put ADMIN_PUBLIC_KEY_SPKI
```

Секреты применяются до `--worker` (или сразу после, это не перезапуск кода — но следующий `wrangler deploy` их подхватит).

## Облачённый поллер уведомлений (Telegram/email, cron каждую минуту)

Отправку уведомлений выполняет сам воркер: cron `* * * * *` → `runNotifyTick()`
(`worker/src/notify.mjs` + `worker/src/notify-digest.mjs`). Журнал, настройки и отметки
остаются на легаси-хосте под ключами `<base>-admin-events` / `-admin-notify-settings` /
`-admin-events-done` — их же читает админ-панель. Внешний поллер
(`MediLingua-src/tools/notify-poller.mjs`) больше НЕ нужен — запускать его нельзя
(двойная отправка).

Секреты (без них поллер ничего не шлёт, но читает очередь и пропускает устаревшие
события; «тестовое уведомление» из админ-панели приходит в течение минуты):

```bash
echo -n '<токен бота>'   | XDG_CONFIG_HOME=/home/user/.wrangler-home wrangler secret put TELEGRAM_BOT_TOKEN
echo -n '<chat id>'      | XDG_CONFIG_HOME=/home/user/.wrangler-home wrangler secret put TELEGRAM_CHAT_ID
echo -n '<адрес почты>'  | XDG_CONFIG_HOME=/home/user/.wrangler-home wrangler secret put NOTIFY_EMAIL   # опционально, email-дубль
```

Проверка после выставления секретов: админ-панель → «Уведомления» → «Тестовое
уведомление» → сообщение приходит в Telegram ≤60с, в журнале появляется отметка
«отправлено», индикатор — «поллер активен» (порог 180с, heartbeat каждые 45с).
`NOTIFY_EMAIL` использует formsubmit.co (при первой отправке на почту придёт письмо
подтверждения — подтвердите один раз).

## Ручная проверка после пуша (2 минуты)

1. Откройте `https://oracle777-edu.github.io/Oracle777/` (hard reload, `sw.js` поднят до `medilingua-v77`).
2. Пройдите тест USMLE → XP должен появиться в лидерборде после авто-обновления (мост тянет профиль каждые 5 с).
3. DevTools → Network: запросов к `textdb.dev` быть не должно; видны `mlp-api.azizsamiev161.workers.dev/v1/...`.
4. Админ-панель: «Пользователи» показывает реальные профили; «Выдать Premium»/«Убрать Premium» → в библиотеке
   глава 2 открывается/закрывается **без перезагрузки**; карточка Premium на Главная меняет счётчик.
5. Код активации из Keygen (MLP2/MLM2/MLG2) активируется в модалке оплаты.
6. DevTools → Console без ошибок, Network: админ-запросы `PATCH /v1/admin/profiles/...` дают **200**, а не 401 (см. «Шаг 0»).

## Откат

- **Сайт:** `git revert <sha публикационного коммита> && git push` (или `git push origin <старый sha>:master --force-with-lease`)
  → Pages вернёт `index-v76.js`; старый реестр не менялся, данные целы.
- **Воркер:** `wrangler deployments list` → `wrangler rollback`.
- **D1:** снимок миграции лежит в `mlp_snapshots` и в `~/mlp-prod-backups/`:
  `node scripts/migrate-fresh.mjs --restore --snapshot-id <fresh-...> --yes-restore --database-id <ID> --account-id <ID>`.

## Чего здесь сознательно нет

- Никакого `ALLOW_TEST_HARNESS`, тестовых ключей и тестовых маршрутов в проде (`ci/worker-entry.mjs` включается только при `ALLOW_TEST_HARNESS=1`).
- `backups/` и снимки реальных профилей в репозиторий не попадают — для этого добавлен `.gitignore`, а скрипт
  отказывается писать бэкапы внутрь рабочего дерева.
- Приватных ключей в репозитории нет: подписанные коды выдаёт браузер администратора (`ml-admin-grant-key` в localStorage),
  воркер знает только публичные ключи верификации.
