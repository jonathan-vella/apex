<#
.SYNOPSIS
  Automated setup, verification, update, and uninstall for APEX (apex@apex-plugins) on Windows.

.PARAMETER WithAzureTools
  Also install Azure CLI, Bicep, Terraform, and Azure Developer CLI (azd).

.PARAMETER VerifyOnly
  Check installed tool versions and Python FTS5 without installing or modifying anything.

.PARAMETER Update
  Update apex@apex-plugins (checks that VS Code / Copilot App are closed first).

.PARAMETER Uninstall
  Uninstall apex@apex-plugins (checks that VS Code / Copilot App are closed first).

.EXAMPLE
  .\setup-windows.ps1
  .\setup-windows.ps1 -WithAzureTools
  .\setup-windows.ps1 -VerifyOnly
  .\setup-windows.ps1 -Update
#>
[CmdletBinding()]
param(
  [switch]$WithAzureTools,
  [switch]$VerifyOnly,
  [switch]$Update,
  [switch]$Uninstall,
  [switch]$IncludePrerequisites,
  [string]$LocalMarketplacePath = ""
)

Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"

# Built-in defaults (validated against prereqs.json on every release build)
$MinNode       = "26.13.1"
$MinPython     = "3.15.0"
$MinCopilotCli = "1.0.115"
$MinAzureCli   = "2.55.0"
$MinBicep      = "0.21.0"
$MinTerraform  = "1.11.0"
$MinLefthook   = "2.2.4"
$RequiredMarketplace = "github/awesome-copilot"
$RequiredPlugins = @("microsoft-docs@awesome-copilot", "azure@awesome-copilot")
$Marketplace   = "jonathan-vella/apex-plugins"
$Plugin        = "apex@apex-plugins"
$Plugins       = @("apex@apex-plugins", "apex-diagrams@apex-plugins", "apex-rfi-rfp@apex-plugins", "apex-ops@apex-plugins")

# Override from local prereqs.json when run from a checkout
$PrereqsPath = if ($PSScriptRoot) { Join-Path $PSScriptRoot "prereqs.json" } else { "" }
if ($PrereqsPath -and (Test-Path $PrereqsPath)) {
  $cfg = Get-Content -Raw $PrereqsPath | ConvertFrom-Json
  if ($cfg.node)        { $MinNode       = $cfg.node }
  if ($cfg.python)      { $MinPython     = $cfg.python }
  if ($cfg.copilotCli)  { $MinCopilotCli = $cfg.copilotCli }
  if ($cfg.azureCli)    { $MinAzureCli   = $cfg.azureCli }
  if ($cfg.bicep)       { $MinBicep      = $cfg.bicep }
  if ($cfg.terraform)   { $MinTerraform  = $cfg.terraform }
  if ($cfg.lefthook)    { $MinLefthook   = $cfg.lefthook }
  if ($cfg.PSObject.Properties["requiredMarketplace"] -and $cfg.requiredMarketplace) { $RequiredMarketplace = $cfg.requiredMarketplace }
  if ($cfg.PSObject.Properties["requiredPlugins"] -and $cfg.requiredPlugins) { $RequiredPlugins = @($cfg.requiredPlugins) }
  if ($cfg.marketplace) { $Marketplace   = $cfg.marketplace }
  if ($cfg.plugin)      { $Plugin        = $cfg.plugin }
  if ($cfg.PSObject.Properties["plugins"] -and $cfg.plugins) { $Plugins = @($cfg.plugins) }
}
if ($LocalMarketplacePath) {
  $Marketplace = (Resolve-Path $LocalMarketplacePath).Path
}

function Parse-Semver([string]$Text) {
  if ($Text -match '(\d+\.\d+\.\d+)') { return [version]$Matches[1] }
  return $null
}

function Get-ToolVersion([string]$Cmd, [string[]]$CmdArgs) {
  if (-not (Get-Command $Cmd -ErrorAction SilentlyContinue)) { return $null }
  try {
    $out = (& $Cmd @CmdArgs 2>&1 | Out-String)
    return Parse-Semver $out
  } catch {
    return $null
  }
}

function Test-PythonFts5 {
  if (-not (Get-Command python -ErrorAction SilentlyContinue)) { return $false }
  try {
    $out = (& python -c "import sqlite3; c=sqlite3.connect(':memory:'); c.execute('CREATE VIRTUAL TABLE p USING fts5(x)'); print('FTS5_OK')" 2>&1 | Out-String)
    return $out -match "FTS5_OK"
  } catch {
    return $false
  }
}

function Refresh-Path {
  $machine = [Environment]::GetEnvironmentVariable("Path", "Machine")
  $user    = [Environment]::GetEnvironmentVariable("Path", "User")
  $env:Path = "$machine;$user"
}

function Assert-NoRunningHosts {
  $defaultHome = Join-Path $env:USERPROFILE ".copilot"
  if ($env:COPILOT_HOME -and ([System.IO.Path]::GetFullPath($env:COPILOT_HOME) -ne [System.IO.Path]::GetFullPath($defaultHome))) {
    return
  }
  $running = Get-Process -Name "Code", "Code - Insiders", "Copilot" -ErrorAction SilentlyContinue
  if ($running) {
    Write-Warning "VS Code or GitHub Copilot App is currently running and may lock files under ~/.copilot/installed-plugins/."
    Write-Warning "Close all VS Code and Copilot App windows, then re-run this script."
    exit 1
  }
}

function Install-WingetPackage([string]$Id, [string]$Label) {
  if (-not (Get-Command winget -ErrorAction SilentlyContinue)) {
    throw "winget is required to install $Label automatically. Install App Installer from Microsoft Store or install $Label manually."
  }
  Write-Host "Installing $Label ($Id) via winget..." -ForegroundColor Cyan
  winget install --id $Id --exact --accept-source-agreements --accept-package-agreements
  Refresh-Path
}

function Ensure-Tool([string]$Label, [string]$Cmd, [string[]]$VersionArgs, [string]$MinVersion, [string]$WingetId) {
  $ver = Get-ToolVersion $Cmd $VersionArgs
  $min = [version]$MinVersion
  if ($ver -and $ver -ge $min) {
    Write-Host "[OK]   $Label $ver (>= $MinVersion)" -ForegroundColor Green
    return $true
  }
  if ($VerifyOnly) {
    $found = if ($ver) { $ver.ToString() } else { "not found" }
    Write-Host "[MISS] $Label ($found; requires >= $MinVersion)" -ForegroundColor Yellow
    return $false
  }
  Install-WingetPackage $WingetId $Label
  $ver = Get-ToolVersion $Cmd $VersionArgs
  if ($ver -and $ver -ge $min) {
    Write-Host "[OK]   $Label $ver (>= $MinVersion)" -ForegroundColor Green
    return $true
  }
  Write-Warning "$Label was installed, but a new terminal may be required for PATH changes to take effect."
  return $false
}

function Ensure-CopilotMarketplace([string]$Target) {
  if ($LocalMarketplacePath -and ($Target -eq $Marketplace)) {
    & copilot plugin marketplace remove apex-plugins 2>&1 | Out-Null
  }
  $out = (& copilot plugin marketplace add $Target 2>&1 | Out-String)
  if ($LASTEXITCODE -eq 0 -or $out -match "already (registered|exists|available)|is a default marketplace") {
    Write-Host "[OK]   Copilot plugin marketplace $Target ready" -ForegroundColor Green
    return
  }
  throw "Failed to register Copilot plugin marketplace '$Target':`n$out"
}

function Update-OrInstallPlugin([string]$PluginRef) {
  & copilot plugin update $PluginRef 2>&1 | Out-Null
  if ($LASTEXITCODE -eq 0) {
    Write-Host "[OK]   Updated $PluginRef" -ForegroundColor Green
    return
  }
  & copilot plugin install $PluginRef
  if ($LASTEXITCODE -ne 0) {
    throw "Failed to update or install plugin '$PluginRef' (exit code $LASTEXITCODE)"
  }
}

if ($Uninstall) {
  Assert-NoRunningHosts
  foreach ($p in $Plugins) {
    Write-Host "Uninstalling $p..." -ForegroundColor Cyan
    & copilot plugin uninstall $p
    if ($LASTEXITCODE -ne 0) {
      Write-Host "Skipped $p (not currently installed)." -ForegroundColor DarkYellow
    }
  }
  if ($IncludePrerequisites) {
    foreach ($rp in $RequiredPlugins) {
      Write-Host "Uninstalling prerequisite $rp..." -ForegroundColor Cyan
      & copilot plugin uninstall $rp
      if ($LASTEXITCODE -ne 0) {
        Write-Host "Skipped prerequisite $rp (not currently installed)." -ForegroundColor DarkYellow
      }
    }
  }
  Write-Host "Done. Reopen VS Code and run 'Developer: Restart Local Agent Host' if needed." -ForegroundColor Green
  exit 0
}

if ($Update) {
  Assert-NoRunningHosts
  Ensure-CopilotMarketplace $RequiredMarketplace
  foreach ($rp in $RequiredPlugins) {
    Write-Host "Ensuring prerequisite $rp..." -ForegroundColor Cyan
    Update-OrInstallPlugin $rp
  }
  Ensure-CopilotMarketplace $Marketplace
  foreach ($p in $Plugins) {
    Write-Host "Updating $p..." -ForegroundColor Cyan
    Update-OrInstallPlugin $p
  }
  & copilot plugin list
  Write-Host "Done. Reopen VS Code and run 'Developer: Restart Local Agent Host' if needed." -ForegroundColor Green
  exit 0
}

Write-Host "=== APEX Windows Setup ($Plugin) ===" -ForegroundColor Cyan

$ok = $true
$ok = (Ensure-Tool "Node.js"            "node"    @("--version") $MinNode       "OpenJS.NodeJS.LTS") -and $ok
$ok = (Ensure-Tool "Python"             "python"  @("--version") $MinPython     "Python.Python.3.15") -and $ok
$ok = (Ensure-Tool "GitHub Copilot CLI" "copilot"  @("--version") $MinCopilotCli "GitHub.Copilot") -and $ok
$ok = (Ensure-Tool "Lefthook"           "lefthook" @("version")   $MinLefthook   "evilmartians.lefthook") -and $ok

if (Test-PythonFts5) {
  Write-Host "[OK]   Python sqlite3 FTS5" -ForegroundColor Green
} else {
  Write-Host "[MISS] Python sqlite3 FTS5 check failed" -ForegroundColor Yellow
  $ok = $false
}

if ($WithAzureTools) {
  $ok = (Ensure-Tool "Azure CLI"  "az"        @("version", "--output", "tsv") $MinAzureCli  "Microsoft.AzureCLI") -and $ok
  $ok = (Ensure-Tool "Bicep"      "bicep"     @("--version")                 $MinBicep     "Microsoft.Bicep") -and $ok
  $ok = (Ensure-Tool "Terraform"  "terraform" @("version")                   $MinTerraform "Hashicorp.Terraform") -and $ok
  if (Get-Command azd -ErrorAction SilentlyContinue) {
    Write-Host "[OK]   Azure Developer CLI (azd)" -ForegroundColor Green
  } elseif (-not $VerifyOnly) {
    Install-WingetPackage "Microsoft.Azd" "Azure Developer CLI (azd)"
  } else {
    Write-Host "[OPT]  Azure Developer CLI (azd) not found" -ForegroundColor DarkYellow
  }
}

if ($VerifyOnly) {
  if ($ok) {
    Write-Host "`nAll checked prerequisites meet APEX minimums." -ForegroundColor Green
    exit 0
  }
  Write-Host "`nOne or more prerequisites are missing or below minimum version." -ForegroundColor Yellow
  exit 1
}

Write-Host "`nInstalling mandatory prerequisite plugins ($($RequiredPlugins -join ', '))..." -ForegroundColor Cyan
Ensure-CopilotMarketplace $RequiredMarketplace
foreach ($rp in $RequiredPlugins) {
  & copilot plugin install $rp
  if ($LASTEXITCODE -ne 0) { throw "Failed to install prerequisite plugin '$rp' (exit code $LASTEXITCODE)" }
}

Write-Host "`nInstalling APEX plugins ($($Plugins -join ', ')) from $Marketplace..." -ForegroundColor Cyan
Ensure-CopilotMarketplace $Marketplace
foreach ($p in $Plugins) {
  & copilot plugin install $p
  if ($LASTEXITCODE -ne 0) { throw "Failed to install APEX plugin '$p' (exit code $LASTEXITCODE)" }
}
& copilot plugin list

Write-Host "`nAPEX is ready. Open VS Code, Copilot CLI, or Copilot App and run /apex-health or /apex-start." -ForegroundColor Green
