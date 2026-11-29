# Настройка отправки сообщений об ошибках

Ниже — порядок действий на вашем компьютере. Секреты не отправляйте в чат и не добавляйте в Git.

## 1. Обновить репозиторий

Откройте PowerShell в папке проекта:

```powershell
cd E:\Ai\OpenCode\TrackFix
git pull --rebase origin main
git status
```

Рабочее дерево должно быть чистым.

## 2. Создать или проверить GitHub App

Создание GitHub App доступно только на сайте GitHub в браузере. Приложение GitHub на телефоне для этого не подходит.

Самая быстрая ссылка:

<https://github.com/settings/apps/new>

Если искать через меню:

1. В правом верхнем углу GitHub нажмите на аватар.
2. Выберите **Settings**. Это настройки аккаунта, не настройки репозитория.
3. Слева внизу выберите **Developer settings**.
4. Выберите **GitHub Apps**.
5. Нажмите **New GitHub App**.

Убедитесь, что вы авторизованы как `RomanLyavin`. Если зашли под другим аккаунтом, приложение будет создано не в том профиле.
3. Поля:
   - **GitHub App name**: `TrackFix Bug Reports` или другое понятное имя.
   - **Homepage URL**: `https://github.com/RomanLyavin/TrackFix`.
   - **Webhook URL**: оставьте пустым.
   - **Webhook / Active**: снимите галочку.
4. В разделе **Repository permissions** задайте:
   - **Issues** → `Read and write`;
   - **Contents** → `Read and write`.
5. В разделе **Where can this GitHub App be installed?** выберите `Only on this account`.
6. Нажмите **Create GitHub App**.
7. На странице приложения скопируйте **App ID**.
8. Нажмите **Generate a private key**. Скачается файл `.pem`.
9. Нажмите **Install App**, выберите аккаунт и репозиторий `RomanLyavin/TrackFix`.
10. Узнайте installation ID:
    - откройте <https://github.com/settings/installations>;
    - нажмите **Configure** рядом с вашим приложением;
    - в адресе страницы будет число вида `.../settings/installations/12345678` — это и есть installation ID.

## 3. Преобразовать ключ в PKCS#8

Скачанный ключ обычно начинается с `-----BEGIN RSA PRIVATE KEY-----`. Worker умеет работать только с `-----BEGIN PRIVATE KEY-----`.

На этом компьютере `openssl` не добавлен в PATH, но он есть в составе Git for Windows. В PowerShell используйте полный путь и оператор `&`.

Сначала посмотрите точное имя скачанного файла:

```powershell
Get-ChildItem "$env:USERPROFILE\Downloads" -Filter *.pem | Select-Object Name
```

Затем выполните (если имя файла отличается — замените его):

```powershell
& "C:\Program Files\Git\usr\bin\openssl.exe" pkcs8 -topk8 -nocrypt `
  -in "$env:USERPROFILE\Downloads\trackfix-bug-report-key.pem" `
  -out "$env:USERPROFILE\Downloads\trackfix-bug-report-key.pkcs8.pem"
```

Проверьте первую строку:

```powershell
Get-Content "$env:USERPROFILE\Downloads\trackfix-bug-report-key.pkcs8.pem" -TotalCount 1
```

Первая строка должна быть:

```text
-----BEGIN PRIVATE KEY-----
```

## 4. Подготовить локальный файл секретов

В PowerShell:

```powershell
cd E:\Ai\OpenCode\TrackFix\worker\bug-report
Copy-Item .dev.vars.example .dev.vars
notepad .dev.vars
```

Заполните три строки:

```text
GITHUB_APP_ID=123456
GITHUB_INSTALLATION_ID=12345678
GITHUB_PRIVATE_KEY="-----BEGIN PRIVATE KEY-----\n...\n-----END PRIVATE KEY-----"
```

Чтобы получить ключ в одну строку с `\n`, выполните перед этим:

```powershell
$pem = Get-Content -Raw "$env:USERPROFILE\Downloads\trackfix-bug-report-key.pkcs8.pem"
$oneLine = $pem.Replace("`r`n", "`n").Replace("`n", "\n").Trim()
"GITHUB_PRIVATE_KEY=`"$oneLine`"" | Set-Clipboard
```

Затем вставьте скопированную строку в `.dev.vars` вместо строки `GITHUB_PRIVATE_KEY=...`.

`.dev.vars` уже добавлен в `.gitignore`. Никогда не коммитьте его и файл `.pem`.

## 5. Установить и задеплоить Worker

В той же папке `worker\bug-report`:

```powershell
npm install
npx wrangler login
npm test
npx wrangler dev
```

Проверьте, что локальный Worker запускается. Затем остановите его клавишей `Ctrl+C`.

Запишите секреты в Cloudflare:

```powershell
npx wrangler secret put GITHUB_APP_ID
npx wrangler secret put GITHUB_INSTALLATION_ID
npx wrangler secret put GITHUB_PRIVATE_KEY
```

Каждая команда запросит значение. Для `GITHUB_PRIVATE_KEY` вставьте ту же одну строку с `\n`, но без префикса `GITHUB_PRIVATE_KEY=`.

Задеплойте Worker:

```powershell
npx wrangler deploy
```

В выводе будет адрес вида:

```text
https://trackfix-bug-report.<ваш-поддомен>.workers.dev
```

Скопируйте **именно этот адрес**.

Внимание: это **не** адрес из строки браузера вида:

```text
https://dash.cloudflare.com/.../workers/subdomain
```

Такая ссылка ведёт в панель управления Cloudflare, а не к API. Если записать её в конфиг, браузер покажет `Failed to fetch`.

Если `npx wrangler deploy` не выводит адрес, перезапустите команду — рабочий адрес всегда печатается после успешного деплоя. Worker по имени из `wrangler.toml` называется `trackfix-bug-report`.

## 6. Заменить заглушку адреса в двух файлах

Выполните целиком в одном окне PowerShell. Команды используют абсолютные пути, поэтому не важно, в какой папке вы сейчас находитесь:

```powershell
Set-Location -LiteralPath "E:\Ai\OpenCode\TrackFix"
$root = "E:\Ai\OpenCode\TrackFix"
$url = "https://trackfix-bug-report.<ваш-поддомен>.workers.dev"
if ($url -match 'dash\.cloudflare\.com' -or $url -notmatch '^https://') {
  throw 'Нужен публичный HTTPS-адрес Worker вида https://trackfix-bug-report.<поддомен>.workers.dev, а не ссылка на панель Cloudflare'
}
$encoding = New-Object System.Text.UTF8Encoding($false)
$configPath = Join-Path $root "docs\js\bug-report-config.js"
$stringsPath = Join-Path $root "app\src\main\res\values\strings.xml"

$config = [System.IO.File]::ReadAllText($configPath).Replace('https://replace-me.workers.dev', $url)
[System.IO.File]::WriteAllText($configPath, $config, $encoding)

$strings = [System.IO.File]::ReadAllText($stringsPath).Replace('https://replace-me.workers.dev', $url)
[System.IO.File]::WriteAllText($stringsPath, $strings, $encoding)

Select-String -LiteralPath $configPath,$stringsPath -Pattern $url
```

В выводе `Select-String` должны появиться обе строки с вашим адресом.

Если снова появится путь `C:\WINDOWS\system32\docs\...`, значит вы запускаете только отдельную строку без первых двух команд `Set-Location` и `$root`, либо используете относительный путь. Используйте блок целиком.

### Если уже закоммитили не тот адрес

Сейчас в репозитории записана ссылка на панель Cloudflare. Повторите шаг 6 с правильным адресом из `npx wrangler deploy`, затем сделайте новый коммит:

```powershell
Set-Location -LiteralPath "E:\Ai\OpenCode\TrackFix"
git add docs\js\bug-report-config.js app\src\main\res\values\strings.xml BUG_REPORT_SETUP_RU.md
git commit -m "Fix bug report Worker endpoint"
git push origin main
```

После пуша обновите страницу сайта жёстко: `Ctrl+F5`.

## 7. Закоммитить адрес

```powershell
Set-Location -LiteralPath "E:\Ai\OpenCode\TrackFix"
git add docs\js\bug-report-config.js app\src\main\res\values\strings.xml BUG_REPORT_SETUP_RU.md
git commit -m "Configure bug report Worker endpoint"
git push origin main
```

## 8. Проверить отправку

1. Откройте веб-версию: <https://romanlyavin.github.io/TrackFix/>.
2. Откройте **О программе** → **поделиться багом**.
3. Прикрепите небольшой `.gpx` или `.fit`, напишите комментарий и укажите почту.
4. Нажмите **отправить**.
5. Откройте <https://github.com/RomanLyavin/TrackFix/issues> — должен появиться новый issue.
6. Проверьте ветку `bug-reports`: вложения должны лежать в `reports/<номер issue>/`.
7. Ответьте заявителю на указанную почту.

Если отправка не прошла, посмотрите логи Worker:

```powershell
cd E:\Ai\OpenCode\TrackFix\worker\bug-report
npx wrangler tail
```

Если сайт показывает `Internal bug-report error`:

1. Перезадеплойте Worker из текущей папки:

   ```powershell
   npx wrangler deploy
   ```

2. Повторите отправку. После исправления ответ и логи показывают точную причину, а не общий текст.
3. Если причина связана с `GITHUB_PRIVATE_KEY`, проверьте:
   - первая строка исходного `.pem` должна быть `-----BEGIN RSA PRIVATE KEY-----`;
   - после преобразования — `-----BEGIN PRIVATE KEY-----`;
   - в секрете Cloudflare не должно быть кавычек и префикса `GITHUB_PRIVATE_KEY=`.

   Пример правильного значения секрета:

   ```text
   -----BEGIN PRIVATE KEY-----\nMIIE...\n-----END PRIVATE KEY-----
   ```

## Важные замечания

- Для Android нужно собрать и установить APK из обновлённого кода. В уже опубликованном APK 1.8.0 этой формы нет.
- Для веба достаточно пуша в `main`; GitHub Pages подхватит изменения в течение короткого времени.
- Версию приложения и GitHub release я не менял.
- Секреты хранятся только в Cloudflare и локальном `.dev.vars`, который не попадает в Git.
