# Runs a freshly built setup.exe silently on a CI runner and checks what it did
# (INST-01, test-build.yml): the right PC must get a working install, the wrong
# one must get exit code 2 and nothing installed.
#
# It really installs Paperling for the current user, so it only runs in CI.
#
# Usage: ./scripts/test-windows-setup.ps1 -Dir <folder with one *-setup.exe> -Expect Installs|Refuses
param(
    [Parameter(Mandatory = $true)][string]$Dir,
    [Parameter(Mandatory = $true)][ValidateSet("Installs", "Refuses")][string]$Expect,
    [string]$PreviousSetup
)

$ErrorActionPreference = "Stop"
if (-not $env:CI) { throw "This installs Paperling for real. It is meant for CI runners only." }

# Only the wrong-PC test searches an unpacked artifact with nested paths.
$setup = @(Get-ChildItem -LiteralPath $Dir -File -Filter "*-setup.exe" -Recurse:($Expect -eq "Refuses"))
if ($setup.Count -ne 1) { throw "Expected one *-setup.exe in $Dir, found $($setup.Count)" }

$exe = Join-Path $env:LOCALAPPDATA "Paperling\paperling.exe"
$uninstallKey = "HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\Paperling"

function Invoke-Setup([string]$Arguments, $Installer = $setup[0]) {
    Write-Host "Running $($Installer.Name) $Arguments"
    $p = Start-Process -FilePath $Installer.FullName -ArgumentList $Arguments -PassThru -Wait -WindowStyle Hidden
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

# INST-03: the combined upload can succeed with just one installer. Check
# both native filenames here because the NSIS launcher itself is always x86.
$config = Get-Content -LiteralPath (Join-Path $PSScriptRoot "../src-tauri/tauri.conf.json") -Raw | ConvertFrom-Json
$arch = [System.Runtime.InteropServices.RuntimeInformation]::OSArchitecture.ToString().ToLowerInvariant()
$prefix = "$($config.productName)_$($config.version)_$arch"
$msi = @(Get-ChildItem -LiteralPath (Join-Path $setup[0].Directory.Parent.FullName "msi") -File -Filter "*.msi")
if ($setup[0].Name -cne "$prefix-setup.exe" -or $setup[0].Length -eq 0 -or
    $msi.Count -ne 1 -or $msi[0].Name -cne "${prefix}_en-US.msi" -or $msi[0].Length -eq 0) {
    throw "Expected nonempty NSIS and MSI installers for $prefix"
}
Write-Host "Verified $($setup[0].Name) and $($msi[0].Name)"

# INST-08. Test Build exercises a clean install. A signed draft must also
# replace the previous public executable, even if NSIS returns success early.
$first = $setup[0]
$expected = $config.version
if ($PreviousSetup) {
    $first = Get-Item -LiteralPath $PreviousSetup
    if ($first.Name -cnotmatch "^Paperling_([0-9]+[.][0-9]+[.][0-9]+)_${arch}-setup[.]exe$") {
        throw "Expected a previous $arch installer"
    }
    $expected = $Matches[1]
    if ([version]$expected -ge [version]$config.version) { throw "Previous installer must be older" }
}
foreach ($arguments in "/S", "/S /UPDATE") {
    $code = Invoke-Setup $arguments $first
    if ($code -ne 0) { throw "Expected exit code 0 for $arguments, got $code" }
    if (-not (Test-Path $exe)) { throw "$exe is missing after $arguments" }
    if (-not (Test-Path $uninstallKey)) { throw "No uninstall entry after $arguments" }
    $info = (Get-Item -LiteralPath $exe).VersionInfo
    $actual = "$($info.FileMajorPart).$($info.FileMinorPart).$($info.FileBuildPart)"
    if ($actual -cne $expected) { throw "Expected Paperling $expected after $arguments, got $actual" }
    Write-Host "Verified installed Paperling $actual"
    $first = $setup[0]
    $expected = $config.version
}
Write-Host "OK: installed and updated"
