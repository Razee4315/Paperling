# Runs a freshly built setup.exe silently on a CI runner and checks what it did
# (INST-01, test-build.yml): the right PC must get a working install, the wrong
# one must get exit code 2 and nothing installed.
#
# It really installs Paperling for the current user, so it only runs in CI.
#
# Usage: ./scripts/test-windows-setup.ps1 -Dir <folder with one *-setup.exe> -Expect Installs|Refuses
param(
    [Parameter(Mandatory = $true)][string]$Dir,
    [Parameter(Mandatory = $true)][ValidateSet("Installs", "Refuses")][string]$Expect
)

$ErrorActionPreference = "Stop"
if (-not $env:CI) { throw "This installs Paperling for real. It is meant for CI runners only." }

$setup = @(Get-ChildItem $Dir -Recurse -Filter "*-setup.exe")
if ($setup.Count -ne 1) { throw "Expected one *-setup.exe in $Dir, found $($setup.Count)" }

$exe = Join-Path $env:LOCALAPPDATA "Paperling\paperling.exe"
$uninstallKey = "HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\Paperling"

function Invoke-Setup([string]$Arguments) {
    Write-Host "Running $($setup[0].Name) $Arguments"
    $p = Start-Process $setup[0].FullName -ArgumentList $Arguments -PassThru -Wait
    Write-Host "Exit code $($p.ExitCode)"
    return $p.ExitCode
}

if ($Expect -eq "Refuses") {
    $code = Invoke-Setup "/S"
    if ($code -ne 2) { throw "Expected exit code 2 on the wrong kind of PC, got $code" }
    if ((Test-Path $exe) -or (Test-Path $uninstallKey)) { throw "Refused, but something was installed" }
    Write-Host "OK: refused, nothing installed"
    exit 0
}

# Second run: what an update over an existing install looks like.
foreach ($arguments in "/S", "/S /UPDATE") {
    $code = Invoke-Setup $arguments
    if ($code -ne 0) { throw "Expected exit code 0 for $arguments, got $code" }
    if (-not (Test-Path $exe)) { throw "$exe is missing after $arguments" }
    if (-not (Test-Path $uninstallKey)) { throw "No uninstall entry after $arguments" }
}
Write-Host "OK: installed and updated"
