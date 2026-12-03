param($Request)
$ErrorActionPreference = 'Stop'

Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes, WindowsBase, System.Drawing
Add-Type -ReferencedAssemblies System.Drawing -TypeDefinition @'
using System;
using System.Drawing;
using System.Drawing.Imaging;
using System.IO;
using System.Runtime.InteropServices;
using System.Collections.Generic;
using System.Threading;

public static class DesktopControl {
    [StructLayout(LayoutKind.Sequential)] public struct Rect { public int Left, Top, Right, Bottom; }
    [StructLayout(LayoutKind.Sequential)] public struct Point { public int X, Y; }
    [StructLayout(LayoutKind.Sequential)] struct Input { public uint Type; public InputData Data; }
    [StructLayout(LayoutKind.Explicit)] struct InputData {
        [FieldOffset(0)] public Keyboard Key;
        [FieldOffset(0)] public Mouse Mouse;
    }
    [StructLayout(LayoutKind.Sequential)] struct Keyboard {
        public ushort Key, Scan; public uint Flags, Time; public IntPtr Extra;
    }
    [StructLayout(LayoutKind.Sequential)] struct Mouse {
        public int X, Y; public uint Data, Flags, Time; public IntPtr Extra;
    }
    delegate bool WindowCallback(IntPtr window, IntPtr data);
    [DllImport("user32.dll")] static extern bool EnumWindows(WindowCallback callback, IntPtr data);
    [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr window);
    [DllImport("user32.dll")] public static extern bool IsWindow(IntPtr window);
    [DllImport("user32.dll")] public static extern bool PostMessage(IntPtr window, uint message, IntPtr wParam, IntPtr lParam);
    [DllImport("user32.dll")] public static extern IntPtr GetDlgItem(IntPtr window, int id);
    [DllImport("user32.dll")] static extern bool SetProcessDpiAwarenessContext(IntPtr context);
    [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] static extern bool SetForegroundWindow(IntPtr window);
    [DllImport("user32.dll")] static extern bool BringWindowToTop(IntPtr window);
    [DllImport("user32.dll")] static extern int GetWindowLong(IntPtr window, int index);
    [DllImport("user32.dll")] static extern bool SetWindowPos(IntPtr window, IntPtr insertAfter, int x, int y, int width, int height, uint flags);
    [DllImport("user32.dll")] static extern uint GetDpiForWindow(IntPtr window);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern IntPtr SendMessageTimeout(IntPtr window, uint message, IntPtr wParam, IntPtr lParam, uint flags, uint timeout, out IntPtr result);
    [DllImport("user32.dll")] static extern bool IsIconic(IntPtr window);
    [DllImport("user32.dll")] static extern bool ShowWindow(IntPtr window, int command);
    [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr window, out int processId);
    [DllImport("user32.dll")] static extern bool GetWindowRect(IntPtr window, out Rect bounds);
    [DllImport("user32.dll")] static extern bool SetCursorPos(int x, int y);
    [DllImport("user32.dll")] static extern bool GetCursorPos(out Point point);
    [DllImport("user32.dll")] static extern IntPtr WindowFromPoint(Point point);
    [DllImport("user32.dll")] static extern IntPtr GetAncestor(IntPtr window, uint flags);
    [DllImport("user32.dll")] static extern bool PrintWindow(IntPtr window, IntPtr dc, uint flags);
    [DllImport("user32.dll")] static extern uint SendInput(uint count, Input[] inputs, int size);

    public static void UsePhysicalPixels() { SetProcessDpiAwarenessContext(new IntPtr(-4)); }
    public static int ProcessId(IntPtr window) {
        int id;
        GetWindowThreadProcessId(window, out id);
        return id;
    }
    public static IntPtr[] Windows(int processId) {
        var result = new List<IntPtr>();
        EnumWindows(delegate(IntPtr window, IntPtr data) {
            if (IsWindowVisible(window) && (processId == 0 || ProcessId(window) == processId)) result.Add(window);
            return true;
        }, IntPtr.Zero);
        return result.ToArray();
    }
    public static Rect Bounds(IntPtr window) {
        Rect bounds;
        if (!GetWindowRect(window, out bounds)) throw new InvalidOperationException("Window is no longer available.");
        return bounds;
    }
    public static void Focus(IntPtr window) {
        if (IsIconic(window)) ShowWindow(window, 9);
        if (GetForegroundWindow() == window) return;
        SetForegroundWindow(window);
        Thread.Sleep(50);
        if (GetForegroundWindow() == window) return;
        BringWindowToTop(window);
        if (GetForegroundWindow() == window) return;
        bool promote = (GetWindowLong(window, -20) & 8) == 0 &&
            SetWindowPos(window, new IntPtr(-1), 0, 0, 0, 0, 0x13);
        try { TryCaptionActivation(window); }
        finally { if (promote) SetWindowPos(window, new IntPtr(-2), 0, 0, 0, 0, 0x13); }
    }
    static bool IsCaption(IntPtr window, Point point) {
        if (GetAncestor(WindowFromPoint(point), 2) != window) return false;
        int coordinates = ((point.Y & 0xffff) << 16) | (point.X & 0xffff);
        IntPtr hit;
        return SendMessageTimeout(window, 0x84, IntPtr.Zero, new IntPtr(coordinates), 2, 50, out hit) != IntPtr.Zero && hit.ToInt64() == 2;
    }
    static void TryCaptionActivation(IntPtr window) {
        // Only click non-client caption pixels confirmed to belong to the target.
        // Never use a desktop-wide key or send input to another foreground window.
        var bounds = Bounds(window);
        int step = Math.Max(4, (int)GetDpiForWindow(window) / 12);
        for (int offset = step; offset <= step * 8 && bounds.Top + offset < bounds.Bottom; offset += step) {
            for (int column = 1; column < 12; column++) {
                var point = new Point { X = bounds.Left + column * (bounds.Right - bounds.Left) / 12, Y = bounds.Top + offset };
                if (!IsCaption(window, point)) continue;
                Point original;
                if (!GetCursorPos(out original) || !SetCursorPos(point.X, point.Y)) return;
                try {
                    Point actual;
                    if (GetCursorPos(out actual) && actual.X == point.X && actual.Y == point.Y && IsCaption(window, point)) {
                        var click = MouseClick();
                        SendInput((uint)click.Length, click, Marshal.SizeOf(typeof(Input)));
                        Thread.Sleep(100);
                    }
                } finally {
                    Point actual;
                    if (GetCursorPos(out actual) && actual.X == point.X && actual.Y == point.Y) SetCursorPos(original.X, original.Y);
                }
                return;
            }
        }
    }
    public static void EnsureFocused(IntPtr window) {
        RequireFocus(window);
    }
    static void RequireFocus(IntPtr window) {
        if (GetForegroundWindow() != window) throw new InvalidOperationException("Target window is not in the foreground. Bring it forward and retry.");
    }
    static void Inject(IntPtr window, Input[] inputs) {
        RequireFocus(window);
        if (SendInput((uint)inputs.Length, inputs, Marshal.SizeOf(typeof(Input))) != inputs.Length)
            throw new InvalidOperationException("Windows did not accept all input.");
    }
    static Input Key(ushort key, ushort scan, uint flags) {
        return new Input { Type = 1, Data = new InputData { Key = new Keyboard { Key = key, Scan = scan, Flags = flags } } };
    }
    public static void Shortcut(IntPtr window, ushort[] keys) {
        var inputs = new List<Input>();
        foreach (ushort key in keys) inputs.Add(Key(key, 0, 0));
        for (int i = keys.Length - 1; i >= 0; --i) inputs.Add(Key(keys[i], 0, 2));
        Inject(window, inputs.ToArray());
    }
    public static void TypeText(IntPtr window, string text) {
        var inputs = new List<Input>();
        foreach (char character in text) {
            if (character == '\r') continue;
            if (character == '\n') { inputs.Add(Key(13, 0, 0)); inputs.Add(Key(13, 0, 2)); }
            else { inputs.Add(Key(0, character, 4)); inputs.Add(Key(0, character, 6)); }
        }
        if (inputs.Count != 0) Inject(window, inputs.ToArray());
    }
    public static void Click(IntPtr window, int x, int y) {
        var bounds = Bounds(window);
        if (x < 0 || y < 0 || x >= bounds.Right - bounds.Left || y >= bounds.Bottom - bounds.Top)
            throw new InvalidOperationException("Point is outside the target window.");
        var point = new Point { X = bounds.Left + x, Y = bounds.Top + y };
        RequireFocus(window);
        if (GetAncestor(WindowFromPoint(point), 2) != window || !SetCursorPos(point.X, point.Y) ||
            GetAncestor(WindowFromPoint(point), 2) != window)
            throw new InvalidOperationException("The target point is covered by another window.");
        Inject(window, MouseClick());
    }
    static Input[] MouseClick() {
        return new[] {
            new Input { Data = new InputData { Mouse = new Mouse { Flags = 2 } } },
            new Input { Data = new InputData { Mouse = new Mouse { Flags = 4 } } }
        };
    }
    public static string Screenshot(IntPtr window) {
        var bounds = Bounds(window);
        int width = bounds.Right - bounds.Left, height = bounds.Bottom - bounds.Top;
        if (IsIconic(window) || width <= 0 || height <= 0 || (long)width * height > 17000000)
            throw new InvalidOperationException("Window is minimized or its size cannot be captured.");
        using (var bitmap = new Bitmap(width, height))
        using (var graphics = Graphics.FromImage(bitmap))
        using (var stream = new MemoryStream()) {
            IntPtr dc = graphics.GetHdc();
            try {
                if (!PrintWindow(window, dc, 2)) throw new InvalidOperationException("This window did not provide an image.");
            } finally { graphics.ReleaseHdc(dc); }
            bitmap.Save(stream, ImageFormat.Png);
            return Convert.ToBase64String(stream.ToArray());
        }
    }
}
'@
[DesktopControl]::UsePhysicalPixels()

function Describe-Process($Process) {
    [pscustomobject]@{
        id = $Process.Id
        name = $Process.ProcessName
        started = $Process.StartTime.ToUniversalTime().Ticks.ToString()
    }
}

if ($Request.action -eq 'list') {
    $ids = [DesktopControl]::Windows(0) | ForEach-Object { [DesktopControl]::ProcessId($_) } | Sort-Object -Unique
    $apps = @(foreach ($id in $ids) {
        if ($id -eq $Request.hostId) { continue }
        try { Describe-Process (Get-Process -Id $id -ErrorAction Stop) } catch { continue }
    })
    return @{ apps = $apps }
}

if ($Request.action -eq 'open') {
    $processName = [IO.Path]::GetFileNameWithoutExtension($Request.executable)
    $existing = @(Get-Process -Name $processName -ErrorAction SilentlyContinue | ForEach-Object Id)
    $process = Start-Process -FilePath $Request.executable -PassThru
    for ($attempt = 0; $attempt -lt 40; $attempt++) {
        if (@([DesktopControl]::Windows($process.Id)).Count) { return @{ app = (Describe-Process $process) } }
        # A launcher may activate an existing process. Only accept the approved
        # executable or the packaged Notepad produced by the system launcher.
        $foreground = [DesktopControl]::ProcessId([DesktopControl]::GetForegroundWindow())
        $candidates = @(Get-Process -Name $processName -ErrorAction SilentlyContinue | Where-Object {
            ($_.Path -eq $Request.executable -or ($Request.systemNotepad -and $_.Path -match '(?i)\\WindowsApps\\Microsoft\.WindowsNotepad_')) -and
            @([DesktopControl]::Windows($_.Id)).Count
        })
        $active = $candidates | Where-Object Id -eq $foreground | Select-Object -First 1
        if ($active) { return @{ app = (Describe-Process $active) } }
        $newApp = $candidates | Where-Object { $_.Id -notin $existing } | Select-Object -First 1
        if ($newApp) { return @{ app = (Describe-Process $newApp) } }
        if ($attempt -ge 5 -and $candidates.Count -eq 1) {
            return @{ app = (Describe-Process $candidates[0]) }
        }
        Start-Sleep -Milliseconds 200
    }
    throw 'The application did not expose a visible window.'
}

$target = Get-Process -Id $Request.app.id
if ((Describe-Process $target).started -ne $Request.app.started) { throw 'The selected application has exited. Select it again.' }
$windows = @([DesktopControl]::Windows($target.Id))
if (!$windows.Count) { throw 'The selected application has no visible windows.' }
$foreground = [DesktopControl]::GetForegroundWindow()
$window = if ($Request.window) {
    $windows | Where-Object { $_.ToInt64().ToString() -eq $Request.window } | Select-Object -First 1
} elseif ($foreground -in $windows) { $foreground } else { $windows[0] }
if (!$window) { throw 'The requested window does not belong to the selected application.' }

function Set-TargetFocus {
    [DesktopControl]::Focus($window)
    if ([DesktopControl]::GetForegroundWindow() -ne $window) {
        # Let the target's own accessibility provider focus its window if Windows
        # declined the foreground request from this short-lived helper process.
        try { [System.Windows.Automation.AutomationElement]::FromHandle($window).SetFocus() } catch { }
    }
    [DesktopControl]::EnsureFocused($window)
}

if ($Request.action -eq 'screenshot') { return @{ window = $window.ToInt64().ToString(); png = [DesktopControl]::Screenshot($window) } }
if ($Request.action -eq 'close') {
    # WM_CLOSE uses the application's normal close path and respects save prompts.
    if (![DesktopControl]::PostMessage($window, 0x0010, [IntPtr]::Zero, [IntPtr]::Zero)) { throw 'Windows did not accept the close request.' }
    for ($attempt = 0; $attempt -lt 30; $attempt++) {
        if (![DesktopControl]::IsWindow($window)) { return @{ result = '已关闭目标窗口' } }
        Start-Sleep -Milliseconds 100
    }
    throw 'The window is still open. Check for an application confirmation dialog.'
}
if ($Request.action -eq 'activate') { Set-TargetFocus; return @{ result = '已激活目标窗口' } }
if ($Request.action -eq 'type') { Set-TargetFocus; [DesktopControl]::TypeText($window, $Request.text); return @{ result = '已输入文字' } }
if ($Request.action -eq 'key') { Set-TargetFocus; [DesktopControl]::Shortcut($window, [uint16[]]$Request.keys); return @{ result = '已发送快捷键' } }
if ($Request.action -eq 'click' -and !$Request.control) {
    Set-TargetFocus
    [DesktopControl]::Click($window, $Request.x, $Request.y)
    return @{ result = '已点击目标窗口' }
}

$root = [System.Windows.Automation.AutomationElement]::FromHandle($window)
$walker = [System.Windows.Automation.TreeWalker]::ControlViewWalker
$queue = New-Object 'System.Collections.Generic.Queue[System.Windows.Automation.AutomationElement]'
# Common file dialogs expose OK/Cancel in the Win32 tree. Inspect those
# controls before the folder contents can consume the observation budget.
foreach ($id in @(1, 2)) {
    $button = [DesktopControl]::GetDlgItem($window, $id)
    if ($button -ne [IntPtr]::Zero) {
        $queue.Enqueue([System.Windows.Automation.AutomationElement]::FromHandle($button))
    }
}
$queue.Enqueue($root)
$controls = New-Object 'System.Collections.Generic.List[object]'
$seen = New-Object 'System.Collections.Generic.HashSet[string]'
for ($count = 0; $queue.Count -gt 0 -and $count -lt 100; $count++) {
    $element = $queue.Dequeue()
    try {
        $current = $element.Current
        # Do not traverse into embedded controls hosted by another process.
        if ($current.ProcessId -ne $target.Id) { continue }
        $control = $element.GetRuntimeId() -join '.'
        if (!$seen.Add($control)) { continue }
        if ($Request.action -eq 'click' -and $control -eq $Request.control) {
            if (!$current.IsEnabled) { throw 'The target control is disabled.' }
            Set-TargetFocus
            $point = New-Object System.Windows.Point
            if (!$element.TryGetClickablePoint([ref]$point)) { throw 'The target control has no clickable point.' }
            $bounds = [DesktopControl]::Bounds($window)
            [DesktopControl]::Click($window, [int]($point.X - $bounds.Left), [int]($point.Y - $bounds.Top))
            return @{ result = '已点击目标控件' }
        }
        if ($Request.action -eq 'observe') {
            $value = $null
            $pattern = $null
            if (!$current.IsPassword) {
                if ($element.TryGetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern, [ref]$pattern)) {
                    $value = $pattern.Current.Value
                } elseif ($element.TryGetCurrentPattern([System.Windows.Automation.TextPattern]::Pattern, [ref]$pattern)) {
                    $value = $pattern.DocumentRange.GetText(250)
                }
            }
            $name = if ($current.IsPassword) { '' } else { $current.Name }
            if ($name.Length -gt 200) { $name = $name.Substring(0, 200) }
            if ($value.Length -gt 250) { $value = $value.Substring(0, 250) }
            $controls.Add(@{ id = $control; name = $name; automationId = $current.AutomationId; type = $current.ControlType.ProgrammaticName; value = $value; focused = $current.HasKeyboardFocus })
        }
        $child = $walker.GetFirstChild($element)
        for ($siblings = 0; $child -and $siblings -lt 100 -and $queue.Count -lt 100; $siblings++) {
            $queue.Enqueue($child)
            $child = $walker.GetNextSibling($child)
        }
    } catch [System.Windows.Automation.ElementNotAvailableException] { continue }
}
if ($Request.action -eq 'click') { throw 'Control is no longer available. Observe the window again.' }
return [ordered]@{ title = $root.Current.Name; window = $window.ToInt64().ToString(); windows = @($windows | ForEach-Object { $_.ToInt64().ToString() }); controls = $controls }
