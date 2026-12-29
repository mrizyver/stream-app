$ErrorActionPreference = 'Stop'
if ($env:GITHUB_ACTIONS -ne 'true' -or $env:RUNNER_ENVIRONMENT -ne 'github-hosted' -or
    $env:RUNNER_OS -ne 'Windows' -or $env:RUNNER_ARCH -notin @('ARM64', 'X64') -or
    (Get-CimInstance Win32_ComputerSystem).Model -notmatch 'Virtual Machine|Virtual Platform|KVM|VMware|VirtualBox') {
    throw 'The audio fixture requires a disposable Windows GitHub runner.'
}
if (@(Get-PnpDevice -Class AudioEndpoint -PresentOnly -ErrorAction SilentlyContinue).Count) {
    throw 'Expected an empty audio device list before installing the test cable.'
}

$package = Join-Path $env:RUNNER_TEMP 'VBCABLE_Driver_Pack46.zip'
$folder = Join-Path $env:RUNNER_TEMP 'roomtone-cable'
Invoke-WebRequest 'https://download.vb-audio.com/Download_CABLE/VBCABLE_Driver_Pack46.zip' -OutFile $package
if ((Get-FileHash $package -Algorithm SHA256).Hash -ne 'bc44e8974191a5a2427d6c979e2dab08dbb09925f3f435dfa2f0ba3e45b6eb90') {
    throw 'VB-CABLE archive checksum mismatch.'
}
Expand-Archive $package -DestinationPath $folder
$catalog = Get-AuthenticodeSignature (Join-Path $folder 'vbaudio_cable64_win10.cat')
if ($catalog.Status -ne 'Valid') { throw "Invalid driver catalog: $($catalog.Status)" }
Write-Host "Verified driver catalog: $($catalog.SignerCertificate.Subject)"

# Register the root device first. PnPUtil installs signed drivers only on matching devices.
Add-Type -TypeDefinition @'
using System;
using System.ComponentModel;
using System.Runtime.InteropServices;
using System.Text;
public static class CableDevice {
    [StructLayout(LayoutKind.Sequential)]
    struct Device { public int size; public Guid cls; public int id; public IntPtr reserved; }
    [DllImport("setupapi.dll", SetLastError=true)]
    static extern IntPtr SetupDiCreateDeviceInfoList(ref Guid cls, IntPtr parent);
    [DllImport("setupapi.dll", SetLastError=true, CharSet=CharSet.Unicode)]
    static extern bool SetupDiCreateDeviceInfo(IntPtr list, string name, ref Guid cls,
        string description, IntPtr parent, uint flags, ref Device device);
    [DllImport("setupapi.dll", SetLastError=true, CharSet=CharSet.Unicode)]
    static extern bool SetupDiSetDeviceRegistryProperty(IntPtr list, ref Device device,
        uint property, byte[] value, int size);
    [DllImport("setupapi.dll", SetLastError=true)]
    static extern bool SetupDiCallClassInstaller(uint operation, IntPtr list, ref Device device);
    [DllImport("setupapi.dll")]
    static extern bool SetupDiDestroyDeviceInfoList(IntPtr list);
    static void Check(bool ok) {
        if (!ok) throw new Win32Exception(Marshal.GetLastWin32Error());
    }
    public static void Register() {
        var media = new Guid("4d36e96c-e325-11ce-bfc1-08002be10318");
        var list = SetupDiCreateDeviceInfoList(ref media, IntPtr.Zero);
        Check(list != new IntPtr(-1));
        try {
            var device = new Device { size = Marshal.SizeOf(typeof(Device)) };
            const uint DICD_GENERATE_ID = 1, SPDRP_HARDWAREID = 1, DIF_REGISTERDEVICE = 25;
            Check(SetupDiCreateDeviceInfo(list, "MEDIA", ref media, null, IntPtr.Zero, DICD_GENERATE_ID, ref device));
            var id = Encoding.Unicode.GetBytes("VBAudioVACWDM\0\0");
            Check(SetupDiSetDeviceRegistryProperty(list, ref device, SPDRP_HARDWAREID, id, id.Length));
            Check(SetupDiCallClassInstaller(DIF_REGISTERDEVICE, list, ref device));
        } finally { SetupDiDestroyDeviceInfoList(list); }
    }
}
'@
[CableDevice]::Register()
pnputil /add-driver (Join-Path $folder 'vbMmeCable64_win10.inf') /install
if ($LASTEXITCODE -ne 0) { throw "Driver installation failed: $LASTEXITCODE" }
for ($attempt = 0; $attempt -lt 30; $attempt++) {
    $endpoints = @(Get-PnpDevice -Class AudioEndpoint -PresentOnly -ErrorAction SilentlyContinue | Where-Object Status -eq 'OK')
    if ($endpoints.FriendlyName -match '^(Speakers|CABLE In(put| 16 Ch)) \(VB-Audio Virtual Cable\)$') { break }
    Start-Sleep -Seconds 1
}
$endpoints | Format-Table Status, FriendlyName
if (!($endpoints.FriendlyName -match '^(Speakers|CABLE In(put| 16 Ch)) \(VB-Audio Virtual Cable\)$') -or ($endpoints.FriendlyName -notmatch 'VB-Audio')) {
    throw 'Expected only the VB-CABLE virtual endpoints.'
}
