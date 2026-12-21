# Выкладывает рабочую копию расширения на Яндекс Диск, чтобы поставить его на другом
# компьютере (Mac): Chrome -> chrome://extensions -> «Загрузить распакованное» -> эта папка.
# Повторный запуск обновляет копию (лишнее удаляется), на Mac потом нажать «Обновить».
# В копию идёт local-config.js с токеном бота: папка лежит только на личном Диске.
#   powershell -File tools\to-yandex-disk.ps1

param(
  [string]$Dest = "$env:USERPROFILE\Yandex.Disk\Расширения\Сводка комментариев YouTube"
)

$src = Split-Path -Parent $PSScriptRoot
$excludeDirs = '.git', '.github', '.claude', 'docs', 'tests', 'tools', 'node_modules', '__pycache__'
$excludeFiles = 'check-consts.mjs', 'check-exports.mjs', 'check-syntax.sh', 'README.md', '.gitignore',
  'local-config.example.js', '*.log', 'Thumbs.db', '.DS_Store'

if (-not (Test-Path "$src\manifest.json")) { throw "Нет manifest.json в $src" }
if (-not (Test-Path "$src\local-config.js")) { Write-Warning "Нет local-config.js: без токена сводки работать не будут" }
if (-not (Test-Path "$src\vendor\transformers\transformers.min.js")) {
  Write-Warning "Нет vendor\transformers: не будет поиска по смыслу (см. vendor/build-transformers.mjs)"
}

New-Item -ItemType Directory -Force $Dest | Out-Null
robocopy $src $Dest /MIR /XD @excludeDirs /XF @excludeFiles /NFL /NDL /NJH /NP /R:1 /W:1 | Out-Null
if ($LASTEXITCODE -ge 8) { throw "robocopy завершился с ошибкой $LASTEXITCODE" }

$ver = (Get-Content "$Dest\manifest.json" -Raw -Encoding UTF8 | ConvertFrom-Json).version
$files = Get-ChildItem $Dest -Recurse -File
"Готово: версия $ver, файлов $($files.Count), $([math]::Round(($files | Measure-Object Length -Sum).Sum / 1MB, 1)) МБ"
"Папка: $Dest"
if (-not (Get-Process -Name 'YandexDisk*' -ErrorAction SilentlyContinue)) {
  Write-Warning "Яндекс Диск не запущен: копия уйдёт в облако, когда он запустится"
}
