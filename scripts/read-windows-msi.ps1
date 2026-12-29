# Keep the COM StringList intact even when it contains zero or one product.
function Get-MsiMember($Object, $Name, [object[]]$Parameters = @()) {
    $value = $Object.GetType().InvokeMember($Name, "GetProperty,InvokeMethod", $null, $Object, $Parameters)
    return ,$value
}

# Open only a local read-only database. The draft tests stop at metadata.
function Read-PaperlingMsi([string]$Path, [string]$Arch, [string]$Version) {
    $installer = New-Object -ComObject WindowsInstaller.Installer
    if ($Path -notmatch '\A[A-Za-z]:[\\/]' -or [IO.Path]::GetExtension($Path) -ine ".msi" -or
        -not [IO.File]::Exists($Path)) { throw "Expected an absolute local MSI path for $Version." }
    $summary = Get-MsiMember $installer SummaryInformation @($Path, 0)
    $platform = ((Get-MsiMember $summary Property 7) -split ';')[0]
    if ($platform -ne $Arch) { throw "Expected a $Arch MSI for $Version." }
    $database = Get-MsiMember $installer OpenDatabase @($Path, 0) # MSIDBOPEN_READONLY
    $view = Get-MsiMember $database OpenView 'SELECT `Property`, `Value` FROM `Property`'
    $properties = @{}
    try {
        $null = Get-MsiMember $view Execute
        while ($row = Get-MsiMember $view Fetch) {
            $properties[(Get-MsiMember $row StringData 1)] = Get-MsiMember $row StringData 2
        }
    } finally { $null = Get-MsiMember $view Close }
    if ($properties.ProductName -cne "Paperling" -or $properties.ProductVersion -cne $Version) {
        throw "Expected a Paperling $Version MSI."
    }
    foreach ($key in "ProductCode", "UpgradeCode") {
        $guid = [guid]::Empty
        if (-not [guid]::TryParseExact($properties[$key], "B", [ref]$guid) -or $guid -eq [guid]::Empty) {
            throw "Invalid $key in the $Version MSI."
        }
    }
    $view = Get-MsiMember $database OpenView 'SELECT `FileName`, `FileSize`, `Component_`, `File` FROM `File`'
    $found = 0
    try {
        $null = Get-MsiMember $view Execute
        while ($row = Get-MsiMember $view Fetch) {
            if ((Get-MsiMember $row StringData 1) -match '(^|\|)paperling\.exe$' -and
                (Get-MsiMember $row IntegerData 2) -gt 0) {
                $found++
                $owner = Get-MsiMember $row StringData 3
                $key = Get-MsiMember $row StringData 4
            }
        }
    } finally { $null = Get-MsiMember $view Close }
    if ($found -ne 1) { throw "Expected one nonempty paperling.exe in the MSI" }

    # Use the registered component path. The install directory can vary.
    $view = Get-MsiMember $database OpenView 'SELECT `Component`, `KeyPath`, `ComponentId` FROM `Component`'
    $component = $null
    try {
        $null = Get-MsiMember $view Execute
        while ($row = Get-MsiMember $view Fetch) {
            if ((Get-MsiMember $row StringData 1) -ceq $owner -and (Get-MsiMember $row StringData 2) -ceq $key) {
                $component = Get-MsiMember $row StringData 3
            }
        }
    } finally { $null = Get-MsiMember $view Close }
    if (-not $component) { throw "Expected a registered Paperling executable component." }
    Write-Host "Verified MSI $Version for $platform"
    [pscustomobject]@{
        Component = $component
        Path = $Path
        Version = $Version
        Code = $properties.ProductCode
        Upgrade = $properties.UpgradeCode
    }
}
