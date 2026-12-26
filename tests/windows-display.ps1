param([switch]$Dismiss)
$ErrorActionPreference = 'Stop'
if ($env:GITHUB_ACTIONS -ne 'true' -or $env:RUNNER_ENVIRONMENT -ne 'github-hosted' -or $env:RUNNER_ARCH -ne 'ARM64') {
    throw 'Only run this display test on the hosted Windows ARM64 VM.'
}
if ($Dismiss) {
    Add-Type -AssemblyName System.Windows.Forms
    [System.Windows.Forms.SendKeys]::SendWait('{ESC}')
    Start-Sleep -Milliseconds 500
    return
}
# The hosted image can leave the Windows welcome page covering the entire
# display. Limit cleanup to the first-logon Web App Host on this throwaway VM.
$session = (Get-Process -Id $PID).SessionId
$setup = @(Get-CimInstance Win32_Process -Filter "Name='WWAHost.exe' AND SessionId=$session")
Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes
$root = [System.Windows.Automation.AutomationElement]::RootElement
$proxy = [System.Windows.Automation.PropertyCondition]::new(
    [System.Windows.Automation.AutomationElement]::ClassNameProperty, 'Shell_OOBEProxy')
if ($setup.Count -eq 1 -and $root.FindFirst('Children', $proxy)) {
    Write-Host 'Closing the first-logon welcome page'
    Stop-Process -Id $setup[0].ProcessId -Force
    Start-Sleep -Seconds 2
}
foreach ($app in Get-Process -Name SystemPropertiesPerformance, SystemPropertiesAdvanced -ErrorAction SilentlyContinue) {
    if ($app.SessionId -eq $session) { [void]$app.CloseMainWindow() }
}
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class MonitorMode {
    [DllImport("user32.dll", CharSet=CharSet.Unicode)]
    static extern bool EnumDisplaySettings(string name, int index, IntPtr mode);
    [DllImport("user32.dll", CharSet=CharSet.Unicode)]
    static extern int ChangeDisplaySettings(IntPtr mode, uint flags);
    public static void SetMode() {
        var mode = Marshal.AllocHGlobal(220);
        try {
            Marshal.Copy(new byte[220], 0, mode, 220);
            Marshal.WriteInt16(mode, 68, 220);
            if (!EnumDisplaySettings(null, -1, mode)) throw new Exception("No display mode");
            Console.WriteLine("Initial display: {0}x{1}", Marshal.ReadInt32(mode, 172), Marshal.ReadInt32(mode, 176));
            for (int i = 0; EnumDisplaySettings(null, i, mode); i++) {
                if (Marshal.ReadInt32(mode, 172) != 1280 || Marshal.ReadInt32(mode, 176) != 720 ||
                    Marshal.ReadInt32(mode, 168) != 32) continue;
                if (ChangeDisplaySettings(mode, 2) != 0) continue;
                Console.WriteLine("Changing display to 1280x720: {0}", ChangeDisplaySettings(mode, 0));
                break;
            }
            if (EnumDisplaySettings(null, -1, mode))
                Console.WriteLine("Current display: {0}x{1}", Marshal.ReadInt32(mode, 172), Marshal.ReadInt32(mode, 176));
        } finally { Marshal.FreeHGlobal(mode); }
    }
}
'@
[MonitorMode]::SetMode()
Add-Type -AssemblyName System.Windows.Forms
[System.Windows.Forms.SendKeys]::SendWait('{ESC}')
$shell = New-Object -ComObject Shell.Application
$shell.MinimizeAll()
Start-Sleep -Seconds 2
