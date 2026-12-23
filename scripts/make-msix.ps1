# Packs a built paperling.exe as an MSIX for the Microsoft Store (STORE-05).
#
# The package is NOT signed: the Store signs it. To install one by hand it needs a
# signature first, see scripts/test-msix.mjs.
#
# Usage: ./scripts/make-msix.ps1 -Exe <paperling.exe> -Arch x64|arm64 -OutFile <file.msix> [-Version 1.5.0.0]
#
# The identity comes from Partner Center -> your app -> Product identity, through
# these environment variables. Without them the result is a test package that the
# Store would refuse, under a name that can't be mistaken for the real one:
#   MSIX_IDENTITY_NAME, MSIX_PUBLISHER, MSIX_PUBLISHER_DISPLAY_NAME
param(
    [Parameter(Mandatory = $true)][string]$Exe,
    [Parameter(Mandatory = $true)][ValidateSet("x64", "arm64")][string]$Arch,
    [Parameter(Mandatory = $true)][string]$OutFile,
    [string]$Version
)

$ErrorActionPreference = "Stop"
$root = Split-Path $PSScriptRoot -Parent

if (-not $Version) {
    # The Store keeps the fourth number for itself: it has to be 0.
    $Version = (Get-Content (Join-Path $root "src-tauri/tauri.conf.json") -Raw | ConvertFrom-Json).version + ".0"
}
if ($Version -notmatch '^[1-9]\d*\.\d+\.\d+\.0$') { throw "Not a Store version: $Version" }

$given = @($env:MSIX_IDENTITY_NAME, $env:MSIX_PUBLISHER, $env:MSIX_PUBLISHER_DISPLAY_NAME | Where-Object { $_ })
if ($given.Count -notin 0, 3) { throw "Set all three MSIX_ identity values or none of them" }
if ($given.Count -eq 3) {
    $values = @{ IDENTITY_NAME = $env:MSIX_IDENTITY_NAME; PUBLISHER = $env:MSIX_PUBLISHER; PUBLISHER_DISPLAY_NAME = $env:MSIX_PUBLISHER_DISPLAY_NAME; DISPLAY_NAME = "Paperling" }
} else {
    Write-Warning "No Partner Center identity: this is a TEST package, not one for the Store."
    $values = @{ IDENTITY_NAME = "PaperlingTest.NotForStore"; PUBLISHER = "CN=Paperling Test"; PUBLISHER_DISPLAY_NAME = "Paperling Test"; DISPLAY_NAME = "Paperling (test)" }
}
$values.VERSION = $Version
$values.ARCH = $Arch

# The newest Windows SDK on this machine, in a build this machine can run.
$tools = Get-ChildItem "${env:ProgramFiles(x86)}\Windows Kits\10\bin\10.*\x64\makeappx.exe" |
    Sort-Object { [version]$_.Directory.Parent.Name } | Select-Object -Last 1
if (-not $tools) { throw "The Windows SDK (makeappx.exe) is not installed" }
$bin = $tools.DirectoryName

$staging = Join-Path ([IO.Path]::GetTempPath()) ("paperling-msix-" + [guid]::NewGuid().ToString("N"))
New-Item -ItemType Directory $staging | Out-Null
try {
    Copy-Item $Exe (Join-Path $staging "paperling.exe")
    Copy-Item (Join-Path $root "LICENSE"), (Join-Path $root "NOTICE") $staging
    Copy-Item (Join-Path $root "src/assets/third-party-notices.txt") $staging

    node (Join-Path $PSScriptRoot "make-msix-assets.mjs") (Join-Path $staging "Assets")
    if ($LASTEXITCODE) { throw "The icons could not be drawn" }

    $manifest = Get-Content (Join-Path $root "src-tauri/windows/msix/AppxManifest.xml") -Raw
    foreach ($key in $values.Keys) { $manifest = $manifest.Replace("@$key@", [Security.SecurityElement]::Escape($values[$key])) }
    if ($manifest -match '@[A-Z_]+@') { throw "Not filled in: $($Matches[0])" }
    [IO.File]::WriteAllText((Join-Path $staging "AppxManifest.xml"), $manifest)

    # The index that lets Windows pick the right icon size.
    $priConfig = Join-Path $staging "priconfig.xml"
    & "$bin\makepri.exe" createconfig /cf $priConfig /dq en-US /o | Out-Null
    if ($LASTEXITCODE) { throw "makepri createconfig failed" }
    & "$bin\makepri.exe" new /pr $staging /cf $priConfig /of (Join-Path $staging "resources.pri") /mn (Join-Path $staging "AppxManifest.xml") /o | Out-Null
    if ($LASTEXITCODE) { throw "makepri new failed" }
    Remove-Item $priConfig

    $outDir = Split-Path $OutFile -Parent
    if ($outDir) { New-Item -ItemType Directory $outDir -Force | Out-Null }
    & "$bin\makeappx.exe" pack /d $staging /p $OutFile /h SHA256 /o
    if ($LASTEXITCODE) { throw "makeappx failed" }
    Write-Host "$OutFile ($([math]::Round((Get-Item $OutFile).Length / 1MB, 1)) MB), $($values.IDENTITY_NAME) $Version $Arch"
} finally {
    Remove-Item $staging -Recurse -Force -ErrorAction SilentlyContinue
}
