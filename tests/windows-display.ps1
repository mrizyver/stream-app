param([switch]$Watch, [switch]$Dismiss)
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
if ($Watch) {
    Add-Type -AssemblyName System.Windows.Forms
    Add-Type -AssemblyName UIAutomationClient
    Add-Type -AssemblyName UIAutomationTypes
    $root = [System.Windows.Automation.AutomationElement]::RootElement
    $condition = [System.Windows.Automation.PropertyCondition]::new(
        [System.Windows.Automation.AutomationElement]::NameProperty, 'Windows Security')
    $cancel = [System.Windows.Automation.PropertyCondition]::new(
        [System.Windows.Automation.AutomationElement]::NameProperty, 'Cancel')
    $electron = [System.Windows.Automation.PropertyCondition]::new(
        [System.Windows.Automation.AutomationElement]::NameProperty, 'Electron')
    $seen = @{}
    for ($i = 0; $i -lt 180; $i++) {
        $windows = $root.FindAll('Children', [System.Windows.Automation.Condition]::TrueCondition)
        foreach ($window in $windows) {
            $app = Get-Process -Id $window.Current.ProcessId -ErrorAction SilentlyContinue
            if (!$app -or $window.Current.IsOffscreen) { continue }
            $key = "$($app.Name) / $($window.Current.ClassName)"
            if (!$seen[$key]) { Write-Host "Display window: $key"; $seen[$key] = $true }
            if ($app.Name -eq 'StartMenuExperienceHost' -and $window.Current.Name -eq 'Start') {
                [System.Windows.Forms.SendKeys]::SendWait('{ESC}')
            }
        }
        $prompt = $root.FindFirst('Children', $condition)
        if ($prompt -and $prompt.FindFirst('Descendants', $electron)) {
            $button = $prompt.FindFirst('Descendants', $cancel)
            if ($button) {
                $button.GetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern).Invoke()
                Write-Host 'Cancelled the network access prompt'
            }
        }
        Start-Sleep -Seconds 1
    }
    return
}
# The hosted image can leave the Windows welcome page covering the entire
# display. Limit cleanup to the first-logon Web App Host on this throwaway VM.
$session = (Get-Process -Id $PID).SessionId
$setup = @(Get-CimInstance Win32_Process -Filter "Name='WWAHost.exe' AND SessionId=$session")
foreach ($hostProcess in $setup) {
    $parent = Get-Process -Id $hostProcess.ParentProcessId -ErrorAction SilentlyContinue
    Write-Host "Web app host parent: $($parent.Name)"
    if ($setup.Count -eq 1 -and (Get-Process -Name explorer -ErrorAction SilentlyContinue | Where-Object SessionId -eq $session)) {
        Write-Host 'Closing the first-logon welcome page'
        Stop-Process -Id $hostProcess.ProcessId -Force
        Start-Sleep -Seconds 2
    }
}
Write-Host "Web app hosts: $($setup.Count)"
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
