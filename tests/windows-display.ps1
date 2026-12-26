$ErrorActionPreference = 'Stop'
if ($env:GITHUB_ACTIONS -ne 'true' -or $env:RUNNER_ENVIRONMENT -ne 'github-hosted' -or $env:RUNNER_ARCH -ne 'ARM64') {
    throw 'Only run this display test on the hosted Windows ARM64 VM.'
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
$shell = New-Object -ComObject Shell.Application
$shell.MinimizeAll()
Start-Sleep -Seconds 2
Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes
$root = [System.Windows.Automation.AutomationElement]::RootElement
$windows = $root.FindAll('Children', [System.Windows.Automation.Condition]::TrueCondition)
foreach ($window in $windows) {
    $app = Get-Process -Id $window.Current.ProcessId -ErrorAction SilentlyContinue
    if (!$app -or $window.Current.IsOffscreen) { continue }
    Write-Host "Visible app $($app.Name) / $($window.Current.ClassName) / $($window.Current.BoundingRectangle)"
    if ($app.Name -notin 'CloudExperienceHost', 'ApplicationFrameHost', 'UserOOBEBroker', 'ShellExperienceHost', 'AccountsControlHost', 'CredentialUIBroker', 'WebViewHost', 'WindowsWelcomeExperience') { continue }
    $buttons = [System.Windows.Automation.PropertyCondition]::new(
        [System.Windows.Automation.AutomationElement]::ControlTypeProperty,
        [System.Windows.Automation.ControlType]::Button)
    foreach ($button in $window.FindAll('Descendants', $buttons)) {
        if ($button.Current.Name -in 'Close', 'Cancel', 'Not now', 'Skip for now', 'Remind me later', 'Skip', 'No thanks', 'Continue', 'Next', 'Sign in', 'Back', 'Maybe later', 'Do this later') {
            Write-Host "Button $($button.Current.Name) at $($button.Current.BoundingRectangle)"
        }
    }
}
