param([switch]$SyncOnly)
$ErrorActionPreference = "Stop"
$LabDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$Repo = (& git -C $LabDir rev-parse --show-toplevel 2>$null)
if (!$Repo) { throw "No se encuentra el repositorio Git. Ejecuta este script desde la carpeta overlay-lab clonada." }
$Repo = $Repo.Trim()
$Log = Join-Path $LabDir "sync-log.txt"
function Log($Message) { Add-Content -Path $Log -Value ("[{0}] {1}" -f (Get-Date -Format "yyyy-MM-dd HH:mm:ss"),$Message) }
try {
  if (!$SyncOnly) {
    # Preserve the user's current local edits before aligning the lab with GitHub.
    foreach ($name in @("app.js","styles.css")) {
      $file = Join-Path $LabDir $name
      if (Test-Path $file) {
        $backup = "$file.before-auto-sync"
        if (!(Test-Path $backup)) { Copy-Item $file $backup }
      }
    }
    & git -C $Repo restore --source=HEAD -- "overlay-lab/app.js" "overlay-lab/styles.css"
    if ($LASTEXITCODE -ne 0) { throw "No se pudieron preparar los archivos locales del laboratorio." }
  } else {
    $dirty = & git -C $Repo status --porcelain -- "overlay-lab/app.js" "overlay-lab/styles.css"
    if ($dirty) { Log "Sincronización omitida: hay cambios locales en app.js o styles.css."; exit 0 }
  }
  & git -C $Repo fetch origin main
  if ($LASTEXITCODE -ne 0) { throw "No se pudo consultar GitHub." }
  & git -C $Repo pull --ff-only origin main
  if ($LASTEXITCODE -ne 0) { throw "No se pudo actualizar sin crear conflictos. Revisa GitHub Desktop." }
  Log "Sincronización completada."
  if (!$SyncOnly) {
    $taskName = "Starlight Overlay Lab Auto Sync"
    $taskCommand = 'powershell.exe -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File "' + $MyInvocation.MyCommand.Path + '" -SyncOnly'
    & schtasks.exe /Create /SC MINUTE /MO 2 /TN $taskName /TR $taskCommand /F | Out-Null
    if ($LASTEXITCODE -ne 0) { throw "No se pudo crear la tarea automática de Windows." }
    Write-Host "Sincronización automática instalada: comprobará GitHub cada 2 minutos." -ForegroundColor Green
    Write-Host "Copias locales guardadas como app.js.before-auto-sync y styles.css.before-auto-sync."
  }
} catch {
  Log ("ERROR: " + $_.Exception.Message)
  Write-Host ("ERROR: " + $_.Exception.Message) -ForegroundColor Red
}
if (!$SyncOnly) { Read-Host "Pulsa Enter para cerrar" }
