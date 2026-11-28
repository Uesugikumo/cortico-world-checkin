$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)
$result = @{ processName = ''; title = ''; idleMs = $null; locked = $null; screenOn = $null; error = $null }
try {
  Add-Type -TypeDefinition @"
using System;
using System.Text;
using System.Runtime.InteropServices;
public static class WayProbe {
 [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
 [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetWindowText(IntPtr h, StringBuilder s, int n);
 [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint p);
 [DllImport("user32.dll")] public static extern bool GetLastInputInfo(ref Input i);
 [DllImport("kernel32.dll")] public static extern uint GetTickCount();
 [DllImport("user32.dll", SetLastError=true)] public static extern IntPtr OpenInputDesktop(uint flags, bool inherit, uint access);
 [DllImport("user32.dll")] public static extern bool CloseDesktop(IntPtr desktop);
 [DllImport("user32.dll")] public static extern bool SystemParametersInfo(uint action, uint param, out bool value, uint flags);
 [StructLayout(LayoutKind.Sequential)] public struct Input { public uint size; public uint time; }
}
"@
  $h = [WayProbe]::GetForegroundWindow(); $s = New-Object System.Text.StringBuilder 2048
  [void][WayProbe]::GetWindowText($h, $s, $s.Capacity); $result.title = $s.ToString()
  [uint32]$processId = 0; [void][WayProbe]::GetWindowThreadProcessId($h, [ref]$processId)
  if ($processId -gt 0) {
    try { $result.processName = (Get-Process -Id $processId -ErrorAction Stop).ProcessName } catch {}
  }
  $i = New-Object WayProbe+Input; $i.size = [System.Runtime.InteropServices.Marshal]::SizeOf($i)
  if ([WayProbe]::GetLastInputInfo([ref]$i)) { $result.idleMs = ([long][WayProbe]::GetTickCount() - [long]$i.time + 4294967296) % 4294967296 }
  $desktop = [WayProbe]::OpenInputDesktop(0, $false, 0x0100)
  if ($desktop -ne [IntPtr]::Zero) { $result.locked = $false; [void][WayProbe]::CloseDesktop($desktop) }
  if ($result.processName -match '^LogonUI$') { $result.locked = $true }
  [bool]$saver = $false
  if ([WayProbe]::SystemParametersInfo(0x0072, 0, [ref]$saver, 0) -and $saver) { $result.screenOn = $false }
} catch {
  $result.error = $_.Exception.Message
}
[Console]::Out.WriteLine(($result | ConvertTo-Json -Compress))
