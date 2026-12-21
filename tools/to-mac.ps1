# Ставит рабочую копию расширения на MacBook по SSH (Host mac в ~/.ssh/config).
# Папка на Mac: ~/Extensions/yt-comment-summary. Её один раз загрузить в Chrome:
# chrome://extensions -> «Режим разработчика» -> «Загрузить распакованное».
# Повторный запуск обновляет копию; на Mac потом нажать «Обновить» у расширения.
#   powershell -File tools\to-mac.ps1

param([string]$HostName = 'mac', [string]$Remote = 'Extensions/yt-comment-summary')

$ErrorActionPreference = 'Stop'
$src = Split-Path -Parent $PSScriptRoot
$stage = Join-Path $env:TEMP 'ytcs-mac-stage'
$tarFile = Join-Path $env:TEMP 'ytcs-mac.tar'
$excludeDirs = '.git', '.github', '.claude', 'docs', 'tests', 'tools', 'node_modules', '__pycache__'
$excludeFiles = 'check-consts.mjs', 'check-exports.mjs', 'check-syntax.sh', 'README.md', '.gitignore',
  'local-config.example.js', '*.log', 'Thumbs.db', '.DS_Store'

robocopy $src $stage /MIR /XD @excludeDirs /XF @excludeFiles /NFL /NDL /NJH /NJS /NP /R:1 /W:1 | Out-Null
if ($LASTEXITCODE -ge 8) { throw "robocopy: ошибка $LASTEXITCODE" }
Remove-Item $tarFile -ErrorAction SilentlyContinue
& "$env:SystemRoot\System32\tar.exe" -cf $tarFile -C $stage .
if ($LASTEXITCODE) { throw "tar: ошибка $LASTEXITCODE" }

& scp -q -o BatchMode=yes $tarFile "${HostName}:/tmp/ytcs-mac.tar"
if ($LASTEXITCODE) { throw "scp: Mac недоступен (ошибка $LASTEXITCODE)" }
# rsync --delete: лишнее убирается, а сама папка не исчезает, пока Chrome держит расширение
$cmd = "rm -rf /tmp/ytcs-stage && mkdir -p /tmp/ytcs-stage ~/$Remote && tar -xf /tmp/ytcs-mac.tar -C /tmp/ytcs-stage && rsync -a --delete /tmp/ytcs-stage/ ~/$Remote/ && rm -rf /tmp/ytcs-stage /tmp/ytcs-mac.tar && grep -m1 -E '^  .version.:' ~/$Remote/manifest.json && find ~/$Remote -type f | wc -l"
& ssh -o BatchMode=yes $HostName $cmd
if ($LASTEXITCODE) { throw "ssh: распаковка на Mac не удалась (ошибка $LASTEXITCODE)" }
Remove-Item $tarFile -ErrorAction SilentlyContinue
"Готово: ~/$Remote на $HostName"
