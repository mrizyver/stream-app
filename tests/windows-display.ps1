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
