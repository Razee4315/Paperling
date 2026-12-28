# INST-07. Use the verified draft downloads on a clean native runner. The
# installer runs twice, so never try this on a user's installed copy.
param(
    [Parameter(Mandatory = $true)][string]$Dir,
    [Parameter(Mandatory = $true)][ValidateSet("x64", "arm64")][string]$Arch,
    [Parameter(Mandatory = $true)][string]$PreviousSetup
)

$ErrorActionPreference = "Stop"
if (-not $IsWindows -or $env:GITHUB_ACTIONS -ne "true" -or $env:RUNNER_ENVIRONMENT -ne "github-hosted") {
    throw "This installs Paperling for real. Use a disposable GitHub-hosted Windows runner."
}
if ([Runtime.InteropServices.RuntimeInformation]::OSArchitecture.ToString() -ne $Arch) {
    throw "Expected a native $Arch runner"
}
$exe = Join-Path $env:LOCALAPPDATA "Paperling/paperling.exe"
if (Test-Path -LiteralPath $exe) { throw "Expected a clean runner without Paperling installed" }

# Windows Installer exposes indexed properties through IDispatch. Open the
# database read-only so none of the MSI's installation actions can run.
function Get-MsiMember($Object, $Name, [object[]]$Parameters = @()) {
    $Object.GetType().InvokeMember($Name, "GetProperty,InvokeMethod", $null, $Object, $Parameters)
}

function Test-PaperlingMsi([string]$Path, $Arch, $Config) {
    $installer = New-Object -ComObject WindowsInstaller.Installer
    $summary = Get-MsiMember $installer SummaryInformation @($Path, 0)
    $template = Get-MsiMember $summary Property 7
    if (($template -split ";")[0] -ne $Arch) { throw "Wrong MSI platform: $template" }

    $database = Get-MsiMember $installer OpenDatabase @($Path, 0)
    $view = Get-MsiMember $database OpenView 'SELECT `Property`, `Value` FROM `Property`'
    Get-MsiMember $view Execute
    $properties = @{}
    while ($row = Get-MsiMember $view Fetch) {
        $properties[(Get-MsiMember $row StringData 1)] = Get-MsiMember $row StringData 2
    }
    Get-MsiMember $view Close
    if ($properties.ProductName -cne $Config.productName -or $properties.ProductVersion -cne $Config.version) {
        throw "Unexpected MSI product: $($properties.ProductName) $($properties.ProductVersion)"
    }

    $view = Get-MsiMember $database OpenView 'SELECT `FileName`, `FileSize` FROM `File`'
    Get-MsiMember $view Execute
    $found = 0
    while ($row = Get-MsiMember $view Fetch) {
        # The long filename can follow the short name and a pipe.
        if ((Get-MsiMember $row StringData 1) -match '(^|\|)paperling\.exe$' -and
            (Get-MsiMember $row IntegerData 2) -gt 0) { $found++ }
    }
    Get-MsiMember $view Close
    if ($found -ne 1) { throw "Expected one nonempty paperling.exe in the MSI" }
    Write-Host "Verified MSI $($Config.version) for $template"
}

# Tauri's bundler patches one UNK marker for NSIS, then restores the
# portable executable. Model just that change while hashing the ZIP stream.
function Get-PaperlingNsisHash([IO.Stream]$Stream) {
    $marker = "__TAURI_BUNDLE_TYPE_VAR_UNK"
    $replacement = [Text.Encoding]::ASCII.GetBytes("__TAURI_BUNDLE_TYPE_VAR_NSS")
    $buffer = [byte[]]::new(32768)
    $carry = 0
    $patched = $false
    $hash = [Security.Cryptography.IncrementalHash]::CreateHash([Security.Cryptography.HashAlgorithmName]::SHA256)
    try {
        do {
            $read = $Stream.Read($buffer, $carry, $buffer.Length - $carry)
            $length = $carry + $read
            # Latin-1 preserves byte offsets. Retain any possible partial
            # marker across reads, and hash every other byte unchanged.
            $block = [Text.Encoding]::Latin1.GetString($buffer, 0, $length)
            $offset = $block.IndexOf($marker, [StringComparison]::Ordinal)
            if ($offset -ge 0) {
                if ($patched -or $offset -ne $block.LastIndexOf($marker, [StringComparison]::Ordinal)) {
                    throw "Duplicate Tauri bundle marker in portable executable"
                }
                $replacement.CopyTo($buffer, $offset)
                $patched = $true
            }
            $carry = if ($read) { [Math]::Min($length, $marker.Length - 1) } else { 0 }
            $hash.AppendData($buffer, 0, $length - $carry)
            [Array]::Copy($buffer, $length - $carry, $buffer, 0, $carry)
        } while ($read)
        if (-not $patched) { throw "Missing Tauri bundle marker in portable executable" }
        [Convert]::ToHexString($hash.GetHashAndReset())
    } finally { $hash.Dispose() }
}

function Get-ExpectedPaperlingNsisHash($Path) {
    $zip = [IO.Compression.ZipFile]::OpenRead($Path)
    try {
        $names = @{}
        foreach ($entry in $zip.Entries) {
            $name = $entry.FullName
            if ($entry.Length -eq 0 -or $names.ContainsKey($name) -or
                $name -notmatch '^(paperling\.exe|[a-z0-9_.-]+\.dll)$') {
                throw "Unexpected portable ZIP entry: $name"
            }
            $names[$name] = $entry
        }
        if (-not $names["paperling.exe"]) { throw "Missing portable paperling.exe" }
        $stream = $names["paperling.exe"].Open()
        try { Get-PaperlingNsisHash $stream }
        finally { $stream.Dispose() }
    } finally { $zip.Dispose() }
}

$config = Get-Content -Raw -LiteralPath (Join-Path $PSScriptRoot "../src-tauri/tauri.conf.json") | ConvertFrom-Json
$prefix = "$($config.productName)_$($config.version)_$Arch"
$setup = Get-Item -LiteralPath (Join-Path $Dir "$prefix-setup.exe")
$msi = Get-Item -LiteralPath (Join-Path $Dir "${prefix}_en-US.msi")
Test-PaperlingMsi $msi.FullName $Arch $config
if ($Arch -eq "x64") {
    $portable = Get-Item -LiteralPath (Join-Path $Dir "$prefix-portable.zip")
    $expectedHash = Get-ExpectedPaperlingNsisHash $portable.FullName
}

# Recreate Tauri's sibling bundle directories without touching the downloads.
$bundle = Join-Path $env:RUNNER_TEMP ("paperling-" + [guid]::NewGuid())
$nsisDir = New-Item -ItemType Directory -Path (Join-Path $bundle "nsis")
$msiDir = New-Item -ItemType Directory -Path (Join-Path $bundle "msi")
Copy-Item -LiteralPath $setup.FullName -Destination $nsisDir.FullName
Copy-Item -LiteralPath $msi.FullName -Destination $msiDir.FullName
& "$PSScriptRoot/test-windows-setup.ps1" -Dir $nsisDir.FullName -Expect Installs -PreviousSetup $PreviousSetup

# The NSIS launcher is x86 for both architectures. Check the installed app
# itself and compare it to the same build packaged by make-portable-zip.ps1.
$reader = [System.Reflection.PortableExecutable.PEReader]::new([IO.File]::OpenRead($exe))
try {
    $expected = if ($Arch -eq "arm64") { "Arm64" } else { "Amd64" }
    if ($reader.PEHeaders.CoffHeader.Machine.ToString() -ne $expected) { throw "Wrong installed CPU for $Arch" }
} finally { $reader.Dispose() }
if ($Arch -eq "x64" -and (Get-FileHash -LiteralPath $exe -Algorithm SHA256).Hash -ne $expectedHash) {
    throw "Installed x64 executable differs from the expected NSIS build of the portable executable"
}
Write-Host "Verified $prefix draft packages"
