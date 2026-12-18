param([ValidateSet('Install','Uninstall')][string]$Action = 'Install')
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$root = Join-Path $env:ProgramFiles 'WeiboGroup'
$exe = Join-Path $root 'weibogroup-service.exe'
$data = Join-Path $env:ProgramData 'WeiboGroup'
$account = 'NT SERVICE\WeiboGroup'

function Invoke-ServiceControl {
    & "$env:SystemRoot\System32\sc.exe" @args
    if ($LASTEXITCODE) { throw "sc.exe failed ($LASTEXITCODE)" }
}

function Stop-Installation {
    $service = Get-Service WeiboGroup
    if ($service.Status -ne 'Stopped') {
        $service.Stop()
        $service.WaitForStatus('Stopped', [TimeSpan]::FromSeconds(150))
    }
}

$existing = Get-Service WeiboGroup -ErrorAction SilentlyContinue
if ($existing) {
    $settings = Get-ItemProperty 'HKLM:\SYSTEM\CurrentControlSet\Services\WeiboGroup'
    if ($settings.ImagePath.Trim('"') -ne $exe -or $settings.ObjectName -ne $account) {
        throw 'A different WeiboGroup service is installed.'
    }
}
if ($Action -eq 'Uninstall') {
    if ($existing) {
        Stop-Installation
        Invoke-ServiceControl delete WeiboGroup
    }
    Get-NetFirewallRule -Name 'WeiboGroup-Viewer-LAN' -ErrorAction SilentlyContinue | Remove-NetFirewallRule
    exit 0
}

if (!(Test-Path "$env:SystemRoot\System32\vcruntime140.dll")) {
    throw 'Microsoft Visual C++ Runtime x64 is required.'
}
if ((Test-Path $root) -and !(Test-Path $exe)) { throw "Directory already in use: $root" }
if ((Test-Path $data) -and ((Get-Item $data).Attributes -band [IO.FileAttributes]::ReparsePoint)) {
    throw "Unexpected reparse point: $data"
}
if (!(Test-Path $data)) { New-Item -ItemType Directory -Path $data | Out-Null }
$backup = "$root.previous"
if (Test-Path $backup) { throw "Previous installation found at $backup" }
$upgrading = Test-Path $exe
$createdShortcuts = @()
if ($existing) { Stop-Installation }
if ($upgrading) { Move-Item -LiteralPath $root -Destination $backup }
try {
    Move-Item -LiteralPath "$root.install" -Destination $root
    if (!$existing) {
        $created = Invoke-CimMethod -ClassName Win32_Service -MethodName Create -Arguments @{
            Name = 'WeiboGroup'
            DisplayName = 'WeiboGroup'
            PathName = '"' + $exe + '"'
            ServiceType = [byte]16
            ErrorControl = [byte]1
            StartMode = 'Automatic'
            StartName = $account
            ServiceDependencies = [string[]]@('Tcpip')
        }
        if ($created.ReturnValue) { throw "Cannot create service ($($created.ReturnValue))" }
    }
    & icacls.exe $data /inheritance:r /grant:r '*S-1-5-18:(OI)(CI)F' '*S-1-5-32-544:(OI)(CI)F' "$($account):(OI)(CI)M"
    if ($LASTEXITCODE) { throw 'Cannot secure data directory' }
    foreach ($folder in 'CommonDesktopDirectory', 'CommonPrograms') {
        $shortcut = Join-Path ([Environment]::GetFolderPath($folder)) 'WeiboGroup.url'
        if (!(Test-Path -LiteralPath $shortcut)) {
            New-Item -ItemType File -Path $shortcut | Out-Null
            $createdShortcuts += $shortcut
        }
        & icacls.exe $shortcut /grant:r "$($account):(GR,GW)"
        if ($LASTEXITCODE) { throw "Cannot prepare shortcut $shortcut" }
    }
    Invoke-ServiceControl config WeiboGroup start= auto
    Invoke-ServiceControl failure WeiboGroup reset= 86400 actions= restart/5000/restart/15000/restart/60000
    Invoke-ServiceControl failureflag WeiboGroup 1
    Invoke-ServiceControl start WeiboGroup
    $service = Get-Service WeiboGroup
    $until = (Get-Date).AddMinutes(5)
    do {
        Start-Sleep -Milliseconds 500
        $service.Refresh()
        if ($service.Status -eq 'Stopped' -or (Get-Date) -gt $until) { throw "Startup failed. Check $data\logs" }
    } until ($service.Status -eq 'Running')
    & "$root\bin\weibogroup-viewer.exe" -config "$data\config.yaml" -healthcheck
    if ($LASTEXITCODE) { throw 'Viewer health check failed' }
} catch {
    foreach ($shortcut in $createdShortcuts) { Remove-Item -LiteralPath $shortcut -Force }
    if (Get-Service WeiboGroup -ErrorAction SilentlyContinue) {
        Stop-Installation
        if (!$existing) { Invoke-ServiceControl delete WeiboGroup }
    }
    if (Test-Path $root) { Move-Item -LiteralPath $root -Destination "$root.install" }
    if ($upgrading) {
        Move-Item -LiteralPath $backup -Destination $root
        if ($existing) { Invoke-ServiceControl start WeiboGroup }
    }
    throw
}
if ($upgrading) { Remove-Item -LiteralPath $backup -Recurse -Force }
