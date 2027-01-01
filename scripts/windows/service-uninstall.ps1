# Remove the scheduled task and stop what it runs. Keeps the store and the
# credential -- health data is not this script's to delete -- unless -Purge.
#
#   npm.cmd run service:uninstall              keep store, credential and log
#   npm.cmd run service:uninstall -- -Purge    delete them too
#
# Anything else changes nothing and exits 2.
param([switch]$Purge)
# Checked before anything is looked for. $args exists only while the script has
# no CmdletBinding and no Parameter attribute.
if ($args.Count -gt 0) {
  [Console]::Error.WriteLine('service-uninstall.ps1 takes no arguments, or -Purge alone to delete the store, the credential and the log too. Nothing was changed.')
  exit 2
}
. (Join-Path $PSScriptRoot '_common.ps1')

# From here on Fail throws: what is missing becomes the reason, not the end of
# the script. Removing the task needs no path; only -Purge does.
function Fail([string]$Message) { throw $Message }

# ReadPaths that throws instead of exiting and keeps node's stderr off the
# console: one line of it is the reason.
function PathsOrThrow([string]$Node) {
  $url = TsxUrl
  $out = @()
  $err = @()
  # Under 'Stop', PowerShell 5.1 ends at the first line on a redirected stderr.
  $ErrorActionPreference = 'Continue'
  foreach ($line in @(& $Node --import $url (Join-Path $Repo 'scripts\windows\paths.ts') $Repo 2>&1)) {
    if ($line -is [System.Management.Automation.ErrorRecord]) { $err += [string]$line.Exception.Message }
    else { $out += [string]$line }
  }
  $code = $LASTEXITCODE
  $ErrorActionPreference = 'Stop'
  if ($code -eq 0) {
    foreach ($line in $err) { [Console]::Error.WriteLine($line) }
    return PathsTable $out
  }
  foreach ($line in $err) {
    if ($line -match '^vitals: (.+)$') {
      $script:Repair = 'correct .env or the environment'
      Fail $Matches[1]
    }
  }
  foreach ($line in $err) {
    if ($line -match '^[A-Za-z]*Error[^:]*: (.+)$') { Fail ('the packages do not load: ' + $Matches[1]) }
  }
  Fail 'the packages do not load'
}

$P = $null
$Reason = ''
$Repair = 'install Node 22 or later, or set VITALS_NODE=C:\path\to\node.exe'
try {
  $Node = FindNode
  $Repair = 'npm.cmd ci'
  $P = PathsOrThrow $Node
} catch {
  $Reason = $_.Exception.Message -replace '( -- run: npm ci|; set VITALS_NODE=.*)$', ''
}

$Self = 'powershell.exe -NoProfile -ExecutionPolicy Bypass -File scripts\windows\service-uninstall.ps1'
if (($null -eq $P) -and $Purge) {
  [Console]::Error.WriteLine('-Purge stopped: the paths of the store and the credential could not be read: ' + $Reason)
  [Console]::Error.WriteLine('Nothing was changed. To remove everything, run these in ' + $Repo + ', in this order:')
  [Console]::Error.WriteLine('  1. ' + $Self)
  [Console]::Error.WriteLine('  2. ' + $Repair)
  [Console]::Error.WriteLine('  3. ' + $Self + ' -Purge')
  exit 1
}

$task = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
StopVitals
if ($task) {
  Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false
  Write-Output "uninstalled task $TaskName"
} else {
  Write-Output "no task $TaskName -- nothing to uninstall"
}

if ($Purge) {
  foreach ($f in @($P.DB, ($P.DB + '-wal'), ($P.DB + '-shm'), $P.TOKEN_FILE)) {
    if (Test-Path -LiteralPath $f) { Remove-Item -LiteralPath $f -Force }
  }
  $logDir = Split-Path -Parent $P.LOG_FILE
  if (Test-Path -LiteralPath $logDir) { Remove-Item -LiteralPath $logDir -Recurse -Force }
  if (Test-Path -LiteralPath $P.STATE_DIR) {
    if (@(Get-ChildItem -LiteralPath $P.STATE_DIR -Force).Count -eq 0) { Remove-Item -LiteralPath $P.STATE_DIR -Force }
  }
  Write-Output ('purged: ' + $P.DB + ' and ' + $P.TOKEN_FILE)
} elseif ($null -ne $P) {
  Write-Output ('kept: ' + $P.DB + ' and ' + $P.TOKEN_FILE + ' (-Purge deletes them)')
} else {
  Write-Output ('kept: the store and the credential; their paths could not be read: ' + $Reason)
  Write-Output ('to delete them too, in ' + $Repo + ': ' + $Repair + ', then ' + $Self + ' -Purge')
}
exit 0
