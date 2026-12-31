# Explicit current-user opt-in. Never called by Setup, the workbench or CLI.
# Disable removes this one shortcut. It does not stop a running collector.
[CmdletBinding(SupportsShouldProcess)]
param(
    [Parameter(Mandatory)]
    [ValidateSet('Enable', 'Disable')]
    [string]$Action
)
$ErrorActionPreference = 'Stop'
$startup = [Environment]::GetFolderPath([Environment+SpecialFolder]::Startup)
if (-not $startup -or -not (Test-Path -LiteralPath $startup -PathType Container)) {
    throw 'Cannot find the current user Startup folder.'
}
$path = Join-Path $startup 'Open-JCAM CNC Fleet.lnk'
$description = 'Open-JCAM CNC Fleet - start read-only monitoring at sign-in'
$exists = Test-Path -LiteralPath $path
if (-not $exists -and $Action -eq 'Disable') {
    Write-Output 'The current user has no Open-JCAM CNC Fleet shortcut.'
    return
}
$shell = New-Object -ComObject WScript.Shell
$link = $shell.CreateShortcut($path)
if ($exists -and ($link.Description -ne $description -or
    [IO.Path]::GetFileName($link.TargetPath) -ne 'open-jcam.exe' -or
    $link.Arguments -notmatch '^fleet start "[^"]+"$')) {
    throw "An unrelated shortcut already exists. Inspect it before proceeding: $path"
}
if ($Action -eq 'Disable') {
    if ($PSCmdlet.ShouldProcess($path, 'Remove current-user login shortcut')) {
        Remove-Item -LiteralPath $path
        Write-Output "Removed login shortcut: $path"
    }
    return
}
$folder = Split-Path -Parent $PSScriptRoot
$engine = Join-Path $folder 'open-jcam.exe'
$config = Join-Path $folder 'factory-fleet.json'
if ($env:OPEN_JCAM_FLEET_CONFIG) { $config = $env:OPEN_JCAM_FLEET_CONFIG }
if (-not (Test-Path -LiteralPath $engine -PathType Leaf)) {
    throw 'Run this script from the extracted Windows package.'
}
if (-not (Test-Path -LiteralPath $config -PathType Leaf)) {
    throw 'Prepare factory-fleet.json and test START_FLEET.cmd before enabling sign-in startup.'
}
$config = (Get-Item -LiteralPath $config).FullName
if ($PSCmdlet.ShouldProcess($path, "Start $engine fleet start with $config at user sign-in")) {
    $link.TargetPath = $engine
    $link.WorkingDirectory = $folder
    $link.Arguments = 'fleet start "' + $config + '"'
    $link.Description = $description
    $link.Save()
    Write-Output "Configured current-user login shortcut: $path"
    Write-Output "Monitoring will start at the next sign-in using $config"
}
