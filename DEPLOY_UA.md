# Як запустити Meta Almanac (усе безкоштовно, лише браузер)

Нічого встановлювати не потрібно: ні Node.js, ні Git. Потрібні акаунти GitHub і Cloudflare (безкоштовні) і браузер Chrome або Edge на комп'ютері. Загалом це 25–35 хвилин.

## 1. Завантажити код на GitHub

1. Розпакуй `meta-almanac.zip`.
2. На GitHub натисни **New repository**, дай назву `meta-almanac`, обери **Public** і натисни Create.
3. На сторінці порожнього репозиторію натисни **uploading an existing file**.
4. Відкрий розпаковану папку `meta-almanac`, виділи **все її вміст** (включно з папкою `.github`) і перетягни у вікно браузера. Потім натисни **Commit changes**.
5. Перевір, що в репозиторії є папка `.github/workflows`. Якщо її немає, перетягни саму папку `.github` ще раз.
6. Settings → Actions → General → Workflow permissions → **Read and write permissions** → Save.

> Якщо Windows не показує папку `.github`: у Провіднику відкрий «Вигляд» → «Показати» → «Приховані елементи».

## 2. Cloudflare: база даних і токен

1. Увійди в dash.cloudflare.com. Відкрий **Workers & Pages**: якщо попросить обрати піддомен `workers.dev`, обери будь-який.
2. **Storage & Databases → D1 → Create database**, назва: `meta-almanac` (саме так) → Create. Скопіюй **Database ID**.
3. **Account ID** видно на сторінці Workers & Pages праворуч. Скопіюй його.
4. Створи API-токен: значок профілю → **My Profile → API Tokens → Create Token**. Обери шаблон **Edit Cloudflare Workers**, натисни **+ Add more** і додай дозвіл **Account · D1 · Edit**. Далі Continue → Create Token, скопіюй токен (його покажуть лише раз).

## 3. Секрети на GitHub

У репозиторії: **Settings → Secrets and variables → Actions → New repository secret**. Додай чотири:

| Назва | Значення |
|---|---|
| `CF_ACCOUNT_ID` | Account ID з кроку 2 |
| `CF_API_TOKEN` | токен з кроку 2 |
| `D1_DATABASE_ID` | Database ID з кроку 2 |
| `IP_SALT` | будь-який довгий випадковий набір символів (з ним IP відвідувачів зберігаються лише як хеш) |

## 4. Розгорнути API

**Actions → Deploy API → Run workflow.** Процес сам:
- створить таблиці в базі;
- розгорне Worker;
- впише його адресу в `web/config.js` і закомітить.

Через 1–2 хвилини має з'явитися зелена галочка. Адресу API видно в лозі кроку «Put the API address into web/config.js». Відкрий `<ця адреса>/api/health`, там має бути `{"ok":true}`.

## 5. Сайт (Cloudflare Pages)

1. Cloudflare → **Workers & Pages → Create → Pages → Connect to Git** → обери репозиторій `meta-almanac`.
2. Framework preset: **None**, Build command: порожньо, Build output directory: **web** → Save and Deploy.
3. Скопіюй адресу сайту, наприклад `https://meta-almanac.pages.dev`.
4. На GitHub: **Settings → Secrets and variables → Actions → вкладка Variables → New repository variable**. Назва `SITE_URL`, значення — адреса сайту.
5. Ще раз **Actions → Deploy API → Run workflow**, щоб API дозволило запити саме з твого сайту.

## 6. Запустити навчання

**Actions → Nightly learning run → Run workflow.** Перший запуск триває до 1,5–2 годин: там є паузи, щоб не перевищити безкоштовні ліміти джерел даних. Далі процес сам запускатиметься щоночі о 02:17 UTC.

## 7. Захист голосів від ботів (необов'язково, але раджу)

1. Cloudflare → **Turnstile → Add widget** → домен сайту → режим Managed.
2. **Site key** встав у `web/config.js` → `TURNSTILE_SITEKEY`. Файл можна редагувати прямо на GitHub (значок олівця).
3. **Secret key**: Cloudflare → Workers & Pages → `meta-almanac-api` → Settings → Variables and Secrets → Add → тип Secret, назва `TURNSTILE_SECRET`.

## Чого чекати

- **Наступного ранку після першого запуску:** імпортуються мети, які вручну веде DexScreener, разом з їхніми токенами. Старші з цих токенів одразу отримують історію обсягів, тож видно архів, статистику мет і коридори. Нові токени теж групуються автоматично.
- **5–6 день:** історію отримують і токени, які сайт знайшов сам.
- **2+ тижні:** даних достатньо для моделі стадії (потрібно 150+ токенів з історією). До того сайт використовує просте правило і прямо про це пише.

## Якщо щось не працює

- Відкрий у GitHub → Actions запуск з червоним хрестиком: кожен крок пише в лог, що зробив. Скопіюй текст помилки і надішли мені.
- «Add these repository secrets first: …» означає, що не додано вказані секрети (крок 3).
- Помилка про `workers.dev` subdomain: відкрий Workers & Pages у Cloudflare, обери піддомен і запусти Deploy API ще раз.
- Помилка «Authentication» або «permission»: у токена немає дозволу D1 Edit або Workers. Створи токен ще раз (крок 2.4) і онови секрет `CF_API_TOKEN`.
