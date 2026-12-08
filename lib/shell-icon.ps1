# Long-lived shell icon worker.
#
# Started once by the plugin host; then reads one JSON request per line on stdin
# and writes one JSON reply per line on stdout:
#   {"id":1,"path":"C:\\a.txt"}  ->  {"id":1,"png":"<base64>"} | {"id":1,"error":"..."}
#
# Uses SHGetFileInfo so the result matches File Explorer exactly, including icons
# contributed by installed applications (PDF, Office, custom associations).

Add-Type -AssemblyName System.Drawing

Add-Type @"
using System;
using System.Runtime.InteropServices;

public static class ShellIconNative
{
    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    public struct SHFILEINFO
    {
        public IntPtr hIcon;
        public int iIcon;
        public uint dwAttributes;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 260)]
        public string szDisplayName;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 80)]
        public string szTypeName;
    }

    [DllImport("shell32.dll", CharSet = CharSet.Unicode)]
    public static extern IntPtr SHGetFileInfo(string pszPath, uint dwFileAttributes, ref SHFILEINFO psfi, uint cbFileInfo, uint uFlags);

    [DllImport("user32.dll", SetLastError = true)]
    public static extern bool DestroyIcon(IntPtr hIcon);

    [DllImport("kernel32.dll")]
    public static extern IntPtr GetCurrentProcess();

    // Trims the process working set: the pages go to the standby list instead of
    // staying resident. The worker answers a burst of icons and then idles, so this
    // keeps its RSS small without changing behaviour.
    [DllImport("kernel32.dll", SetLastError = true)]
    public static extern bool SetProcessWorkingSetSize(IntPtr hProcess, IntPtr dwMinimumWorkingSetSize, IntPtr dwMaximumWorkingSetSize);
}
"@

$SHGFI_ICON = 0x000000100
$SHGFI_LARGEICON = 0x000000000
$SHGFI_USEFILEATTRIBUTES = 0x000000010

function Get-IconPng([string] $path) {
    $info = New-Object ShellIconNative+SHFILEINFO
    $size = [System.Runtime.InteropServices.Marshal]::SizeOf([type]'ShellIconNative+SHFILEINFO')
    $flags = $SHGFI_ICON -bor $SHGFI_LARGEICON
    $exists = Test-Path -LiteralPath $path
    if (-not $exists) { $flags = $flags -bor $SHGFI_USEFILEATTRIBUTES }
    $result = [ShellIconNative]::SHGetFileInfo($path, 0, [ref] $info, $size, $flags)
    if ($result -eq [IntPtr]::Zero -or $info.hIcon -eq [IntPtr]::Zero) { return $null }
    try {
        $icon = [System.Drawing.Icon]::FromHandle($info.hIcon)
        $bitmap = $icon.ToBitmap()
        try {
            $stream = New-Object System.IO.MemoryStream
            $bitmap.Save($stream, [System.Drawing.Imaging.ImageFormat]::Png)
            return [Convert]::ToBase64String($stream.ToArray())
        } finally {
            $bitmap.Dispose()
            $icon.Dispose()
        }
    } finally {
        [void] [ShellIconNative]::DestroyIcon($info.hIcon)
    }
}

# UTF-8 on both directions: otherwise non-ASCII paths (Chinese names) are mangled
# on the way in and the shell lookup silently falls back to the generic icon.
[Console]::InputEncoding = [Text.Encoding]::UTF8
[Console]::OutputEncoding = [Text.Encoding]::UTF8

[Console]::Out.WriteLine('{"ready":true}')
[Console]::Out.Flush()

$stdin = [Console]::In
while ($true) {
    $line = $stdin.ReadLine()
    if ($null -eq $line) { break }
    if ($line.Trim().Length -eq 0) { continue }
    try {
        $request = $line | ConvertFrom-Json
        $png = Get-IconPng $request.path
        if ($null -eq $png) {
            [Console]::Out.WriteLine('{"id":' + $request.id + ',"error":"no icon"}')
        } else {
            [Console]::Out.WriteLine('{"id":' + $request.id + ',"png":"' + $png + '"}')
        }
    } catch {
        $message = $_.Exception.Message.Replace('"', ' ')
        [Console]::Out.WriteLine('{"id":0,"error":"' + $message + '"}')
    }
    [Console]::Out.Flush()
    # Every reply trims the working set; the GC runs periodically because each icon
    # allocates a bitmap and a PNG stream. Wrapped: a failed trim must never stop the
    # worker, otherwise the host would restart the process after every single icon.
    $script:requests = ([int]$script:requests) + 1
    try {
        if (($script:requests % 10) -eq 0) { [GC]::Collect() }
        $null = [ShellIconNative]::SetProcessWorkingSetSize([ShellIconNative]::GetCurrentProcess(), [IntPtr](-1), [IntPtr](-1))
    } catch {
        # Trimming is an optimisation only.
    }
}
