param(
  [Parameter(Mandatory)][string]$IdentityName,
  [Parameter(Mandatory)][string]$Publisher,
  [Parameter(Mandatory)][string]$PublisherDisplayName,
  [Parameter(Mandatory)][ValidatePattern('^[0-9a-fA-F]{64}$')][string]$InstallerSha256
)
$ErrorActionPreference = 'Stop'
if ($IdentityName -notmatch '^[a-zA-Z0-9.-]{3,50}$' -or $Publisher -notmatch '^CN=' -or !$PublisherDisplayName.Trim()) {
  throw 'Copy the product identity from Partner Center.'
}

# Package the published Windows app without running the installer or changing its binaries.
$version = (Get-Content 'package.json' -Raw | ConvertFrom-Json).version
if ($version -notmatch '^\d+\.\d+\.\d+$') { throw 'Expected a stable version.' }
$installer = "Roomtone-$version-win-x64.exe"
$work = Join-Path ([IO.Path]::GetTempPath()) ([guid]::NewGuid().ToString())
$package = Join-Path $work 'package'
$output = Join-Path $PWD "out/Roomtone-$version-win-x64.msix"
$null = New-Item -ItemType Directory -Path "$package/Assets", 'out' -Force
try {
  $exe = Join-Path $work $installer
  Invoke-WebRequest "https://github.com/mrizyver/stream-app/releases/download/v$version/$installer" -OutFile $exe
  if ((Get-FileHash $exe).Hash -ne $InstallerSha256) {
    throw 'The installer differs from the verified release.'
  }
  & 7z x $exe "-o$work/inner" -r 'app-64.7z' -y
  if ($LASTEXITCODE) { throw 'Failed to read the installer.' }
  $archive = @(Get-ChildItem "$work/inner" -Recurse -Filter app-64.7z -File)
  if ($archive.Count -ne 1) { throw 'Expected one x64 payload.' }
  & 7z x $archive[0].FullName "-o$package/app" -y
  if ($LASTEXITCODE) { throw 'Failed to extract the application.' }
  foreach ($file in 'Roomtone.exe','resources/app.asar','resources/native/windows/audio-capture.exe','resources/LICENSE') {
    if (!(Test-Path "$package/app/$file" -PathType Leaf)) { throw "Missing $file" }
  }
  Add-Type -AssemblyName System.Drawing
  $icon = [Drawing.Image]::FromFile((Resolve-Path 'apps/site/public/logo.png').Path)
  try {
    foreach ($size in 44,50,150) {
      $name = if ($size -eq 50) { 'StoreLogo' } else { "Square${size}x${size}Logo" }
      $bitmap = [Drawing.Bitmap]::new($icon, $size, $size)
      $bitmap.Save("$package/Assets/$name.png", [Drawing.Imaging.ImageFormat]::Png)
      $bitmap.Dispose()
    }
  } finally { $icon.Dispose() }
  $publisherXml = [Security.SecurityElement]::Escape($Publisher)
  $nameXml = [Security.SecurityElement]::Escape($PublisherDisplayName)
  @"
<?xml version="1.0" encoding="utf-8"?>
<Package xmlns="http://schemas.microsoft.com/appx/manifest/foundation/windows10"
         xmlns:uap="http://schemas.microsoft.com/appx/manifest/uap/windows10"
         xmlns:rescap="http://schemas.microsoft.com/appx/manifest/foundation/windows10/restrictedcapabilities"
         IgnorableNamespaces="uap rescap">
  <Identity Name="$IdentityName" Publisher="$publisherXml" ProcessorArchitecture="x64" Version="$version.0" />
  <Properties>
    <DisplayName>Room Tone</DisplayName>
    <PublisherDisplayName>$nameXml</PublisherDisplayName>
    <Logo>Assets\StoreLogo.png</Logo>
  </Properties>
  <Resources><Resource Language="en-us" /></Resources>
  <Dependencies>
    <TargetDeviceFamily Name="Windows.Desktop" MinVersion="10.0.22000.0" MaxVersionTested="10.0.26100.0" />
  </Dependencies>
  <Applications>
    <Application Id="Roomtone" Executable="app\Roomtone.exe" EntryPoint="Windows.FullTrustApplication">
      <uap:VisualElements DisplayName="Room Tone" Description="Watch movies together in private calls."
        BackgroundColor="transparent" Square44x44Logo="Assets\Square44x44Logo.png"
        Square150x150Logo="Assets\Square150x150Logo.png" />
      <Extensions>
        <uap:Extension Category="windows.protocol"><uap:Protocol Name="roomtone" /></uap:Extension>
      </Extensions>
    </Application>
  </Applications>
  <Capabilities>
    <Capability Name="internetClient" />
    <rescap:Capability Name="runFullTrust" />
    <DeviceCapability Name="microphone" />
    <DeviceCapability Name="webcam" />
  </Capabilities>
</Package>
"@ | Set-Content "$package/AppxManifest.xml" -Encoding utf8
  $sdk = Join-Path ${env:ProgramFiles(x86)} 'Windows Kits/10/bin'
  $makeappx = Get-ChildItem "$sdk/*/x64/makeappx.exe" | Sort-Object FullName -Descending | Select-Object -First 1
  if (!$makeappx) { throw 'Windows SDK MakeAppx.exe is required.' }
  & $makeappx.FullName pack /d $package /p $output /o
  if ($LASTEXITCODE) { throw 'Package validation failed.' }
  & $makeappx.FullName unpack /p $output /d "$work/check" /o
  if ($LASTEXITCODE) { throw 'Package verification failed.' }
  $manifest = [xml](Get-Content "$work/check/AppxManifest.xml" -Raw)
  if ($manifest.Package.Identity.Name -cne $IdentityName -or $manifest.Package.Identity.Publisher -cne $Publisher -or
      $manifest.Package.Properties.PublisherDisplayName -cne $PublisherDisplayName -or $manifest.Package.Identity.Version -ne "$version.0") {
    throw 'Store identity mismatch.'
  }
  foreach ($file in 'Roomtone.exe','resources/app.asar','resources/native/windows/audio-capture.exe') {
    if ((Get-FileHash "$package/app/$file").Hash -ne (Get-FileHash "$work/check/app/$file").Hash) {
      throw "Package changed $file"
    }
  }
  Get-FileHash $output
} finally {
  Remove-Item -LiteralPath $work -Recurse -Force
}
