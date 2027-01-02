#Requires -Version 7.4
<#
.SYNOPSIS
  Execute reviewed SQL with Go sqlcmd and explicit target-bound authorization.
.DESCRIPTION
  Cross-platform PowerShell counterpart to apex-azure-deploy/scripts/run-sql.sh.
  Requires SQL_SERVER_FQDN, SQL_DATABASE, SQL_APPROVED_TARGET, and SQL_APPROVED_SHA256.
#>
[CmdletBinding()]
param(
  [Parameter(Position = 0)]
  [string]$SqlFile,
  [switch]$Help
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

if ($Help -or -not $SqlFile -or $SqlFile -eq '--help') {
  Write-Output 'Usage: run-sql.ps1 <reviewed.sql>'
  Write-Output 'Requires SQL_SERVER_FQDN, SQL_DATABASE, SQL_APPROVED_TARGET, SQL_APPROVED_SHA256.'
  exit ($(if ($Help -or $SqlFile -eq '--help') { 0 } else { 2 }))
}

if (-not (Test-Path -LiteralPath $SqlFile -PathType Leaf)) {
  [Console]::Error.WriteLine('A reviewed SQL file is required.')
  exit 2
}

$serverFqdn = $env:SQL_SERVER_FQDN
$database = $env:SQL_DATABASE
if (-not $serverFqdn) {
  [Console]::Error.WriteLine('Approved SQL server FQDN is required.')
  exit 2
}
if (-not $database) {
  [Console]::Error.WriteLine('Approved SQL database is required.')
  exit 2
}
if ($env:SQL_APPROVED_TARGET -ne "$serverFqdn/$database") {
  [Console]::Error.WriteLine('SQL target approval is missing or stale.')
  exit 2
}

$actualHash = (Get-FileHash -LiteralPath $SqlFile -Algorithm SHA256).Hash.ToLowerInvariant()
if (-not $env:SQL_APPROVED_SHA256 -or $env:SQL_APPROVED_SHA256.ToLowerInvariant() -ne $actualHash) {
  [Console]::Error.WriteLine('SQL file approval is missing or stale.')
  exit 2
}

# sqlcmd directives (:r, :connect, !!, ED) can run host commands or leave the approved target.
# Go sqlcmd also accepts ED, EXIT, QUIT, RESET and ON ERROR without the colon.
if (@(Get-Content -LiteralPath $SqlFile) -match '^\s*(:|!!|(ED|QUIT|RESET|ON\s+ERROR)(\s|$)|EXIT(\s|\(|$))') {
  [Console]::Error.WriteLine('SQL file contains sqlcmd directives; only T-SQL is allowed.')
  exit 2
}

if (-not (Get-Command sqlcmd -ErrorAction SilentlyContinue)) {
  [Console]::Error.WriteLine('Go sqlcmd is unavailable; SQL execution is unverified.')
  exit 127
}

& sqlcmd -S "tcp:$serverFqdn,1433" -d $database --authentication-method ActiveDirectoryDefault -b -x -i $SqlFile
exit $LASTEXITCODE
