# INST-09. Run in a separate disposable pwsh job, after verifying both public MSI digests.
# Never use Win32_Product here. Querying it can trigger repairs of unrelated software.
param(
    [Parameter(Mandatory)][string]$Previous,
    [Parameter(Mandatory)][string]$Current,
    [Parameter(Mandatory)][ValidatePattern('\A[0-9]+\.[0-9]+\.[0-9]+\z')][string]$FromVersion,
    [Parameter(Mandatory)][ValidatePattern('\A[0-9]+\.[0-9]+\.[0-9]+\z')][string]$ToVersion,
    [Parameter(Mandatory)][ValidateSet("x64", "arm64")][string]$Arch
)

$ErrorActionPreference = "Stop"
if (-not $IsWindows -or $env:GITHUB_ACTIONS -ne "true" -or $env:RUNNER_OS -ne "Windows" -or
    $env:RUNNER_ENVIRONMENT -ne "github-hosted") {
    throw "This installs Paperling. Use a clean GitHub-hosted Windows runner."
}
if ([Runtime.InteropServices.RuntimeInformation]::OSArchitecture.ToString() -ne $Arch) {
    throw "Expected a native $Arch Windows runner."
}
if ([version]$FromVersion -ge [version]$ToVersion) { throw "Expected an increasing version pair." }

. "$PSScriptRoot/read-windows-msi.ps1"

function Invoke-PaperlingMsi([ValidateSet("/i", "/x")]$Action, [string]$Target) {
    $info = [Diagnostics.ProcessStartInfo]::new()
    $info.FileName = [IO.Path]::Combine([Environment]::SystemDirectory, "msiexec.exe")
    $info.UseShellExecute = $false
    $info.CreateNoWindow = $true
    foreach ($argument in $Action, $Target, "/qn", "/norestart") { $info.ArgumentList.Add($argument) }
    $process = [Diagnostics.Process]::Start($info)
    try {
        $process.WaitForExit()
        if ($process.ExitCode -eq 3010) { throw "Installer requires a restart. Cannot verify the upgrade in one job." }
        if ($process.ExitCode -ne 0) { throw "msiexec $Action returned exit code $($process.ExitCode)." }
    } finally { $process.Dispose() }
}

function Assert-PaperlingRegistration($Expected) {
    $related = Get-MsiMember $installer RelatedProducts $old.Upgrade
    $count = Get-MsiMember $related Count
    if ($null -eq $Expected) {
        if ($count -ne 0) { throw "Expected no related Paperling MSI registrations." }
    } elseif ($count -ne 1 -or (Get-MsiMember $related Item 0) -ne $Expected.Code) {
        throw "Expected only the Paperling $($Expected.Version) product code."
    }
    foreach ($package in $old, $new) {
        $state = Get-MsiMember $installer ProductState $package.Code
        if ($null -ne $Expected -and $package.Code -eq $Expected.Code) {
            if ($state -ne 5 -or # INSTALLSTATE_DEFAULT
                (Get-MsiMember $installer ProductInfo @($package.Code, "ProductName")) -cne "Paperling" -or
                (Get-MsiMember $installer ProductInfo @($package.Code, "VersionString")) -cne $package.Version) {
                throw "Expected an installed Paperling $($package.Version)."
            }
        } elseif ($state -ne -1) { # INSTALLSTATE_UNKNOWN
            throw "Unexpected registration for Paperling $($package.Version)."
        }
    }
}

$installer = New-Object -ComObject WindowsInstaller.Installer
$old = Read-PaperlingMsi $Previous $Arch $FromVersion
$new = Read-PaperlingMsi $Current $Arch $ToVersion
if ($old.Upgrade -ne $new.Upgrade -or $old.Code -eq $new.Code) {
    throw "Expected one shared UpgradeCode and two distinct ProductCodes."
}
foreach ($root in $env:LOCALAPPDATA, $env:ProgramFiles, [Environment]::GetEnvironmentVariable("ProgramFiles(x86)")) {
    if ($root -and (Test-Path -LiteralPath (Join-Path $root "Paperling/paperling.exe"))) {
        throw "Found an existing Paperling executable on the runner."
    }
}
foreach ($root in "HKCU:\Software", "HKLM:\Software", "HKLM:\Software\WOW6432Node") {
    if (Test-Path -LiteralPath "$root\Microsoft\Windows\CurrentVersion\Uninstall\Paperling") {
        throw "Found an existing Paperling installer registration."
    }
}
Assert-PaperlingRegistration $null

# Both IDs were absent before the run. Track each attempt before invoking msiexec
# so a failed installation that nevertheless registered a product is also cleaned up.
$attempted = [Collections.Generic.Stack[object]]::new()
$installed = [Collections.Generic.List[string]]::new()
try {
    foreach ($package in $old, $new) {
        $attempted.Push($package)
        Invoke-PaperlingMsi "/i" $package.Path
        Assert-PaperlingRegistration $package
        $path = Get-MsiMember $installer ComponentPath @($package.Code, $package.Component)
        $file = Get-Item -LiteralPath $path
        $installed.Add($file.FullName)
        $v = $file.VersionInfo
        if ($file.Name -ine "paperling.exe" -or "$($v.FileMajorPart).$($v.FileMinorPart).$($v.FileBuildPart)" -cne $package.Version) {
            throw "Expected the installed Paperling executable for $($package.Version)."
        }
        $reader = [Reflection.PortableExecutable.PEReader]::new($file.OpenRead())
        try {
            $expected = if ($Arch -eq "arm64") { "Arm64" } else { "Amd64" }
            if ($reader.PEHeaders.CoffHeader.Machine.ToString() -ne $expected) { throw "Unexpected executable architecture." }
        } finally { $reader.Dispose() }
        Write-Host "Verified installed Paperling $($package.Version) on $Arch."
    }
} finally {
    $cleanupFailed = $false
    foreach ($package in $attempted) {
        try {
            $state = Get-MsiMember $installer ProductState $package.Code
            if ($state -eq -1) { continue }
            if ($state -notin 1, 5) { throw "Unexpected product state during cleanup." }
            Invoke-PaperlingMsi "/x" $package.Code
        } catch {
            $cleanupFailed = $true
            Write-Warning "Could not remove the test registration for Paperling $($package.Version)."
        }
    }
    Assert-PaperlingRegistration $null
    foreach ($path in $installed) {
        if (Test-Path -LiteralPath $path) { throw "The installed Paperling executable was left behind." }
    }
    if ($cleanupFailed) { throw "MSI cleanup reported a failure." }
    Write-Host "Confirmed removal of both test product registrations."
}
