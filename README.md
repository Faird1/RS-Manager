# RS Manager — бесплатный FOSS-аналог MT Manager на Pure Rust + Material Design 3

**RS Manager** — полностью бесплатный проект с открытым исходным кодом (**100% FOSS**, без рекламы, подписок и закрытых VIP-функций): быстрый двухпанельный файловый менеджер, виртуальная файловая система архивов, студия реверс-инжиниринга APK и набор встроенных редакторов/просмотрщиков для Android и браузера.

Написан на **100% Pure Rust** (ядро `rs-core`, HTTP-превью `rs-preview`, оболочка Tauri v2 `rs-tauri`) и **React + TypeScript + Vite** в дизайн-системе **Material Design 3 (Material You)**.

---

## Возможности

### Двухпанельный файловый менеджер и VFS
- **Две независимые панели с вкладками и закладками** — быстрый перенос, копирование, синхронизация и навигация.
- **Виртуальная ФС архивов (`ZIP`, `APK`, `TAR`, `TAR.GZ`, `7z`)** — открывайте архивы как обычные каталоги, просматривайте, извлекайте и редактируйте файлы внутри без ручной распаковки.
- **Пакетные операции и инструменты ФС**:
  - пакетное переименование с предпросмотром (поиск/замена, регулярные выражения, нумерация, смена регистра);
  - свойства файлов и расчёт контрольных сумм (`CRC32`, `MD5`, `SHA-1`, `SHA-256`);
  - изменение прав доступа (`chmod`, в том числе рекурсивно) и создание символических ссылок;
  - рекурсивный поиск по имени и содержимому, текстовый `diff` файлов и сравнение каталогов.

### APK Studio (реверс-инжиниринг и моддинг APK)
- **Инспектор APK** — пакет, версия, SDK, разрешения, активности, сертификаты и структура архива.
- **AXML (бинарный XML)** — декомпиляция и редактирование `AndroidManifest.xml` и XML-ресурсов прямо внутри APK.
- **ARSC (`resources.arsc`)** — просмотр, фильтрация по локалям и пакетное редактирование строковых ресурсов с автоподписью.
- **DEX / Smali (`classes*.dex`)** — список классов, дизассемблирование методов в Smali, поиск и замена строковых констант (с поддержкой regex).
- **Подпись APK v1 + v2 и Zipalign** — выравнивание на 4 байта и криптографическая подпись (встроенный ключ или собственные PEM-ключ и сертификат).
- **Склейка Split APK** (`.apks` / `.xapk` → единый подписанный `.apk`) и **извлечение установленных приложений** с устройства (`list_installed_apks`).

### Редакторы и просмотрщики
- **Редактор кода и текста** — подсветка синтаксиса, автоопределение и переключение кодировок (`UTF-8`, `Windows-1251`, `KOI8-R`, `UTF-16`), управление переводами строк (`LF` / `CRLF`).
- **HEX-редактор** — постраничный просмотр больших бинарных файлов, поиск по hex-последовательностям и ASCII, точечное патчинг-редактирование байтов.
- **Просмотрщик SQLite** — чистый Rust B-tree инспектор таблиц, схем и записей без нативных C-библиотек `libsqlite3`.
- **Просмотр медиа и шрифтов** — встроенный просмотр изображений, аудио, видео и предпросмотр файлов шрифтов (`.ttf`, `.otf`, `.woff`, `.woff2`).

### Сеть, Wi-Fi Share, Root и терминал
- **Сетевые клиенты `WebDAV` и `FTP`** — сохранение подключений, просмотр удалённых каталогов, скачивание и загрузка файлов напрямую между панелями.
- **Wi-Fi Share** — встроенный локальный HTTP-сервер: делитесь файлами с ПК или другого телефона по локальной сети прямо через браузер.
- **Root-режим и встроенный терминал** — переключение root-доступа (`su`) и выполнение shell-команд с отображением stdout/stderr и кода возврата.
- **Material Design 3 (Material You)** — 5 цветовых схем в тёмной и светлой теме, адаптивный интерфейс под смартфоны, планшеты и десктоп.

---

## Архитектура проекта

```text
rs-manager/
├── Cargo.toml                  # Корневой workspace (rs-core и rs-preview)
├── crates/
│   ├── rs-core/                # 100% Pure Rust ядро (VFS, архивы, APK/AXML/ARSC/DEX, редакторы, сеть)
│   ├── rs-preview/             # Локальный HTTP-сервер (Axum) для запуска и превью в браузере
│   └── rs-tauri/               # Оболочка Tauri v2 (dev.rsmanager.app) для Android и десктопа
├── ui/                         # Веб-интерфейс (React + TypeScript + Vite, Material Design 3) -> ui/dist/
├── scripts/
│   └── init-android.sh         # Инициализация Android-проекта, прав AndroidManifest и MainActivity
└── .github/workflows/
    └── android-apk.yml         # CI-сборка .apk и публикация в GitHub Releases (latest-apk)
```

### За что отвечает каждый модуль

1. **`crates/rs-core`** (`rs_core`):
   - `vfs/`: локальная ФС, виртуальная навигация по архивам (`ZIP`, `APK`, `TAR`, `TAR.GZ`, `7z`), пакетное переименование, свойства/хеши, права доступа, симлинки, поиск и diff.
   - `apk/`: инспекция APK, декодер/кодер бинарного XML (`AXML`), редактор `resources.arsc`, парсер/дизассемблер `DEX`/`Smali`, `zipalign`, подпись v1+v2, слияние Split APK и список установленных приложений.
   - `editors/`: текстовый редактор с кодировками, HEX-редактор, медиа-превью, pure-Rust парсер `SQLite`, клиенты `FTP`/`WebDAV`, локальный `Wi-Fi Share` и shell/root-раннер.
   - Все зависимости написаны на чистом Rust (без `*-sys` C-библиотек) для беспроблемной кросс-компиляции под Android NDK (`aarch64-linux-android`).

2. **`crates/rs-preview`** (HTTP-сервер на `axum`):
   - Публикует все 53+ команды `rs-core` через `POST /api/<команда>` и раздаёт собранный фронтенд из `ui/dist/`.
   - Позволяет тестировать и использовать RS Manager в обычном браузере без эмулятора Android.

3. **`crates/rs-tauri`** (**Tauri v2**, `dev.rsmanager.app`):
   - Подключает `ui/dist/` к нативному WebView, задаёт `RS_MANAGER_DATA_DIR` при старте и пробрасывает все команды `rs-core` через `#[tauri::command(rename_all = "snake_case")]`.
   - Исключён из корневого `Cargo.toml` (`exclude = ["crates/rs-tauri"]`), чтобы `cargo test --workspace` и `rs-preview` собирались на любых серверах без системных пакетов `webkit2gtk-4.1` / `gtk+-3.0`.

4. **`ui/`** (`rs-manager-ui`):
   - Интерфейс на React + TypeScript + Vite в стиле Material Design 3.
   - Автоматически определяет окружение: внутри Android/Tauri вызывает `invoke(...)`, а в браузере обращается к `/api/...`.

---

## Локальная разработка, тесты и превью в браузере

### Требования
- **Rust** ([rustup](https://rustup.rs/)): `rustc`, `cargo`, `clippy`, `rustfmt`
- **Node.js 20+** и `npm`

### 1. Сборка веб-интерфейса (`ui/`)

```bash
cd ui
npm install
npm run build
cd ..
```

### 2. Проверка тестами и линтером

Из корня репозитория:

```bash
cargo test --workspace
cargo clippy --workspace --all-targets -- -D warnings
```

### 3. Запуск превью в браузере

```bash
cargo run -p rs-preview
```

Сервер запустится на `http://0.0.0.0:3000` (откройте `http://localhost:3000`).

Переменные окружения:
- `PORT=8080` — изменить порт сервера;
- `RS_MANAGER_UI_DIST=/путь/к/dist` — указать нестандартный путь к собранному UI.

---

## Установка Android `.apk`

### Способ 1: Готовый `.apk` из GitHub Releases (1 клик на телефоне)

Каждый пуш в `main` / `master` и ручной запуск workflow [`.github/workflows/android-apk.yml`](.github/workflows/android-apk.yml) автоматически собирает подписанный `arm64-v8a` APK и публикует его в rolling-релиз **`latest-apk`**:

1. Откройте раздел **Releases → `latest-apk`** в репозитории на GitHub (или прямую ссылку вида `https://github.com/<owner>/<repo>/releases/download/latest-apk/rs-manager-v0.1.0-arm64.apk`).
2. Скачайте **`rs-manager-v0.1.0-arm64.apk`** на смартфон.
3. Откройте скачанный файл и разрешите установку из этого источника (если Android запросит разрешение).
4. При первом запуске выдайте приложению разрешение **«Доступ ко всем файлам»** (`MANAGE_EXTERNAL_STORAGE`), чтобы свободно работать с `/storage/emulated/0`:
   *Настройки → Приложения → RS Manager → Разрешения → Доступ ко всем файлам*.

### Способ 2: Локальная сборка `.apk` на ПК

Понадобятся:
1. **Java JDK 21** (например, Eclipse Temurin 21, `JAVA_HOME`).
2. **Android SDK и NDK 27+**:
   ```bash
   export ANDROID_HOME="$HOME/Android/Sdk"
   export NDK_HOME="$ANDROID_HOME/ndk/<версия_ndk>"
   export PATH="$PATH:$ANDROID_HOME/platform-tools"
   ```
3. **Android-таргет Rust**:
   ```bash
   rustup target add aarch64-linux-android
   ```
4. **Tauri CLI v2**:
   ```bash
   npm install -g @tauri-apps/cli@^2
   ```

Шаги сборки:

```bash
# 1. Сборка фронтенда
cd ui && (npm ci || npm install) && npm run build && cd ..

# 2. Инициализация Android-проекта и патч прав AndroidManifest.xml + MainActivity.kt
./scripts/init-android.sh

# 3. Сборка debug-подписанного APK под arm64-v8a
cd crates/rs-tauri
tauri android build --apk --debug --target aarch64
```

Скрипт `scripts/init-android.sh` идемпотентен и автоматически добавляет в `AndroidManifest.xml` разрешения:
- `READ_EXTERNAL_STORAGE`, `WRITE_EXTERNAL_STORAGE`, `MANAGE_EXTERNAL_STORAGE` (доступ к памяти Android 10–15);
- `INTERNET`, `ACCESS_WIFI_STATE` (WebDAV, FTP и Wi-Fi Share);
- `QUERY_ALL_PACKAGES` (просмотр и извлечение установленных APK на Android 11+),
а также настраивает `MainActivity.kt` под `WindowInsets` и запрос прав на доступ ко всем файлам.

Установка собранного `.apk` по USB:

```bash
adb install -r crates/rs-tauri/gen/android/app/build/outputs/apk/universal/debug/app-universal-debug.apk
```
