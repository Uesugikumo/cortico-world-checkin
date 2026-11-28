param([int]$MaxNodes = 500, [int]$MaxDepth = 15, [int]$TimeoutMs = 2000)
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)
$result = @{ processName = ''; title = ''; blocks = @(); skippedErrors = 0; error = $null }
try {
  Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes
  Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
public static class WayForeground {
 [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
 [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint p);
}
"@
  $h = [WayForeground]::GetForegroundWindow(); [uint32]$processId = 0
  [void][WayForeground]::GetWindowThreadProcessId($h, [ref]$processId)
  if ($processId -gt 0) {
    try { $result.processName = (Get-Process -Id $processId -ErrorAction Stop).ProcessName } catch {}
  }
  $root = [System.Windows.Automation.AutomationElement]::FromHandle($h)
  $result.title = $root.Current.Name
  $walker = [System.Windows.Automation.TreeWalker]::ControlViewWalker
  $queue = New-Object 'System.Collections.Generic.Queue[object]'; $queue.Enqueue(@($root, 0))
  $blocks = New-Object 'System.Collections.Generic.List[object]'; $watch = [Diagnostics.Stopwatch]::StartNew(); $count = 0; $skippedErrors = 0
  while ($queue.Count -gt 0 -and $count -lt $MaxNodes -and $watch.ElapsedMilliseconds -lt $TimeoutMs) {
    $item = $queue.Dequeue(); $node = $item[0]; $depth = [int]$item[1]; $count++
    try {
      $current = $node.Current
      if ($current.IsPassword -or $current.IsOffscreen) { continue }
      $role = switch ($current.ControlType.ProgrammaticName) { 'ControlType.Text' { 'body' } 'ControlType.Document' { 'body' } 'ControlType.Edit' { 'input' } 'ControlType.Button' { 'button' } 'ControlType.TabItem' { 'tab' } 'ControlType.ListItem' { 'list_item' } 'ControlType.Header' { 'heading' } default { 'other' } }
      if ($current.Name) { $blocks.Add(@{ role = $role; text = $current.Name }) }
      if ($depth -lt $MaxDepth) {
        $child = $walker.GetFirstChild($node)
        while ($null -ne $child -and $queue.Count + $count -lt $MaxNodes -and $watch.ElapsedMilliseconds -lt $TimeoutMs) { $queue.Enqueue(@($child, ($depth + 1))); $child = $walker.GetNextSibling($child) }
      }
    } catch {
      $skippedErrors++
    }
  }
  $result.blocks = @($blocks.ToArray())
  $result.skippedErrors = $skippedErrors
} catch {
  $result.error = $_.Exception.Message
}
[Console]::Out.WriteLine(($result | ConvertTo-Json -Compress -Depth 5))
