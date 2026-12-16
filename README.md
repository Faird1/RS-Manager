# lool — двухпанельный файловый менеджер для Android и браузера

**lool** — быстрый двухпанельный файловый менеджер и встроенный редактор/просмотрщик файлов в стиле **MT Manager**, написанный на **Rust** (ядро + сервер/оболочка) и **TypeScript/Vite** (мобильный интерфейс).

Если вы только начинаете знакомство с Rust — это руководство шаг за шагом покажет, как устроен проект, как запускать тесты, открыть приложение в браузере и собрать готовый `.apk` для Android.

---

## Архитектура проекта

Репозиторий разделён на четыре понятные части:

```text
lool/
├── Cargo.toml                  # Корневой workspace (содержит lool-core и lool-preview)
├── crates/
│   ├── lool-core/              # Чистое Rust-ядро без привязки к UI и платформе
│   ├── lool-preview/           # Локальный HTTP-сервер (Axum) для превью в браузере
│   └── lool-tauri/             # Оболочка Tauri v2 для Android и десктопа
├── ui/                         # Веб-интерфейс (Vite + TypeScript), сборка в ui/dist/
├── scripts/
│   └── init-android.sh         # Инициализация Android-проекта и прав доступа к памяти
└── .github/workflows/
    └── android-apk.yml         # Автоматическая сборка .apk на GitHub Actions
```

### За что отвечает каждый модуль

1. **`crates/lool-core`** (библиотека `lool_core`):
   - Вся логика работы с файловой системой: просмотр каталогов (`list_dir`), закладки (`default_bookmarks`), копирование/перемещение/удаление (`copy_entries`, `move_entries`, `delete_entries`), создание папок и файлов, переименование, чтение и сохранение текстовых файлов (с защитой от зависаний на больших файлах и hex-просмотром бинарников).
   - Не зависит от браузера или Android — поэтому её легко тестировать обычным `cargo test`.

2. **`crates/lool-preview`** (HTTP-сервер на `axum`):
   - Оборачивает `lool-core` в HTTP API (`POST /api/<команда>`) и раздаёт статические файлы из `ui/dist/`.
   - Нужен для удобной разработки и проверки приложения прямо в браузере без эмулятора Android.

3. **`crates/lool-tauri`** (приложение на **Tauri v2**):
   - Подключает тот же самый интерфейс из `ui/dist/` к нативному WebView и пробрасывает 10 команд `lool-core` через `#[tauri::command]`.
   - **Почему `crates/lool-tauri` исключён в корневом `Cargo.toml`?**
     В корневом `Cargo.toml` указано `exclude = ["crates/lool-tauri"]`. Для сборки десктопного Tauri на Linux нужны системные библиотеки `webkit2gtk-4.1` и `gtk+-3.0`, которых часто нет в облачных контейнерах и на headless-серверах. Благодаря `exclude` команды `cargo test --workspace` и `cargo run -p lool-preview` работают везде, а `lool-tauri` собирается отдельно — на вашем ПК или в GitHub Actions для Android.

4. **`ui/`** (фронтенд):
   - Адаптивный двухпанельный интерфейс («Левая» / «Правая» панели, вкладки на узком экране, Split View на широком экране, встроенный редактор текста и hex-просмотрщик).
   - Сам определяет среду выполнения: внутри Android/Tauri вызывает `invoke(...)`, а в браузере автоматически шлёт запросы на `/api/...`.

---

## Быстрый старт: тесты и превью в браузере

### Что понадобится
- **Rust** (установить через [rustup](https://rustup.rs/)): `rustc` и `cargo`
- **Node.js 20+** и `npm` (для сборки `ui/`)

### 1. Сборка веб-интерфейса (`ui/`)

```bash
cd ui
npm install
npm run build
cd ..
```

После этого появится папка `ui/dist/` с готовыми HTML/JS/CSS-файлами.

### 2. Запуск тестов и линтера Rust

Из корня репозитория:

```bash
cargo test --workspace
cargo clippy --workspace -- -D warnings
```

- `cargo test --workspace` прогоняет все модульные и интеграционные тесты в `lool-core` и `lool-preview`.
- `cargo clippy` проверяет код на распространённые ошибки и предупреждения.

### 3. Запуск превью в браузере

```bash
cargo run -p lool-preview
```

По умолчанию сервер запустится на `http://0.0.0.0:3000` (можно открыть `http://localhost:3000` в браузере).

Полезные переменные окружения:
- `PORT=8080 cargo run -p lool-preview` — запуск на другом порту.
- `LOOL_UI_DIST=/путь/к/dist cargo run -p lool-preview` — явный путь к собранному фронтенду.

---

## Сборка Android `.apk` локально

Для сборки `.apk` на вашем компьютере (Linux / macOS / Windows WSL2) понадобятся:

1. **Java JDK 17 или 21** (например, Eclipse Temurin 21, переменная `JAVA_HOME`).
2. **Android SDK и NDK** (можно установить через Android Studio → *SDK Manager* → *SDK Tools* → *NDK (Side by side)* и *Android SDK Command-line Tools*).
   Убедитесь, что заданы переменные окружения:
   ```bash
   export ANDROID_HOME="$HOME/Android/Sdk"
   export NDK_HOME="$ANDROID_HOME/ndk/<версия_ndk>"
   export PATH="$PATH:$ANDROID_HOME/platform-tools"
   ```
3. **Android-цели для Rust**:
   ```bash
   rustup target add aarch64-linux-android armv7-linux-androideabi
   ```
4. **Tauri CLI v2**:
   ```bash
   cargo install tauri-cli --version "^2" --locked
   ```

### Шаги сборки `.apk`

1. Соберите фронтенд (если ещё не собирали):
   ```bash
   cd ui && npm install && npm run build && cd ..
   ```
2. Инициализируйте Android-проект и добавьте права на доступ к файлам (`READ_EXTERNAL_STORAGE`, `WRITE_EXTERNAL_STORAGE`, `MANAGE_EXTERNAL_STORAGE`):
   ```bash
   ./scripts/init-android.sh
   ```
   Скрипт можно запускать повторно — он не перезапишет существующую папку `crates/lool-tauri/gen/android` и аккуратно проверит `AndroidManifest.xml`.
3. Соберите отладочный (сразу готовый к установке) `.apk` из папки `crates/lool-tauri`:
   ```bash
   cd crates/lool-tauri
   cargo tauri android build --apk --debug --target aarch64 --target armv7
   ```
   > **Почему `--debug`?** Релизная сборка без собственного keystore создаёт неподписанный файл `*-unsigned.apk`, который Android откажется устанавливать. Флаг `--debug` автоматически подписывает APK тестовым ключом, чтобы файл можно было сразу установить на телефон.

Готовый файл появится по пути:
```text
crates/lool-tauri/gen/android/app/build/outputs/apk/universal/debug/app-universal-debug.apk
```

Установить на телефон по USB (с включённой отладкой по USB):
```bash
adb install -r crates/lool-tauri/gen/android/app/build/outputs/apk/universal/debug/app-universal-debug.apk
```

> **Примечание о доступе к `/storage/emulated/0` на Android 11+:**
> В манифест добавлено разрешение `MANAGE_EXTERNAL_STORAGE`. После установки на телефон разрешите приложению доступ ко всем файлам в системных настройках: *Настройки → Приложения → lool → Разрешения → Доступ ко всем файлам*.

---

## Автоматическая сборка `.apk` через GitHub Actions

Если не хочется ставить Android SDK и NDK на свой компьютер, GitHub соберёт `.apk` сам в облаке!

В файле [`.github/workflows/android-apk.yml`](.github/workflows/android-apk.yml) настроен готовый workflow, который при каждом `push` в `main`/`master`, открытии Pull Request или ручном запуске:
1. Устанавливает Node.js и собирает `ui/dist/`.
2. Ставит Java 21, Rust с Android-таргетами (`aarch64-linux-android`, `armv7-linux-androideabi`), Android SDK/NDK и `tauri-cli`.
3. Запускает `./scripts/init-android.sh`.
4. Собирает `.apk` и загружает его как артефакт.

### Как скачать готовый `.apk` с GitHub:
1. Откройте ваш репозиторий на GitHub и перейдите во вкладку **Actions**.
2. Выберите workflow **Android APK** (можно также нажать **Run workflow** для ручного запуска).
3. Откройте последний успешный запуск и внизу в разделе **Artifacts** скачайте архив **`lool-android-apk`**.
4. Распакуйте архив, перенесите `.apk` на телефон и установите.
