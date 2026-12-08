/**
 * Native OS directory picker for the Host half.
 *
 * Uses the modern Windows Explorer IFileOpenDialog (FOS_PICKFOLDERS) on win32
 * so users see the exact same familiar folder browser as native file uploads,
 * with automatic fallback to WinForms FolderBrowserDialog. Supports macOS
 * (osascript) and Linux (zenity / kdialog) as well.
 *
 * Zero persistent background process; runs on demand when the user clicks
 * "选择文件夹…".
 */
import { execFile } from 'node:child_process'
import { existsSync, statSync } from 'node:fs'
import path from 'node:path'

const PICKER_TIMEOUT_MS = 5 * 60 * 1000

const WIN_PICKER_CS = `
using System;
using System.Runtime.InteropServices;

public static class DshNativeFolderPicker {
  [DllImport("user32.dll")]
  private static extern IntPtr GetForegroundWindow();

  [DllImport("shell32.dll", CharSet = CharSet.Unicode, PreserveSig = true)]
  private static extern int SHCreateItemFromParsingName(
    [MarshalAs(UnmanagedType.LPWStr)] string pszPath,
    IntPtr pbc,
    [In] ref Guid riid,
    [MarshalAs(UnmanagedType.Interface)] out IShellItem ppv
  );

  [ComImport, Guid("DC1C5A9C-E88A-4dde-A5A1-60F82A20AEF7")]
  private class FileOpenDialogRCW {}

  [ComImport, Guid("42f85136-db7e-439c-85f1-e4075d135fc8"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  private interface IFileDialog {
    [PreserveSig] int Show([In] IntPtr parent);
    void SetFileTypes(uint cFileTypes, IntPtr rgFilterSpec);
    void SetFileTypeIndex(uint iFileType);
    void GetFileTypeIndex(out uint piFileType);
    void Advise(IntPtr pfde, out uint pdwCookie);
    void Unadvise(uint dwCookie);
    void SetOptions([In] uint fos);
    void GetOptions(out uint pfos);
    void SetDefaultFolder([In, MarshalAs(UnmanagedType.Interface)] IShellItem psi);
    void SetFolder([In, MarshalAs(UnmanagedType.Interface)] IShellItem psi);
    void GetFolder([MarshalAs(UnmanagedType.Interface)] out IShellItem ppsi);
    void GetCurrentSelection([MarshalAs(UnmanagedType.Interface)] out IShellItem ppsi);
    void SetFileName([In, MarshalAs(UnmanagedType.LPWStr)] string pszName);
    void GetFileName([MarshalAs(UnmanagedType.LPWStr)] out string pszName);
    void SetTitle([In, MarshalAs(UnmanagedType.LPWStr)] string pszTitle);
    void SetOkButtonLabel([In, MarshalAs(UnmanagedType.LPWStr)] string pszText);
    void SetFileNameLabel([In, MarshalAs(UnmanagedType.LPWStr)] string pszLabel);
    void GetResult([MarshalAs(UnmanagedType.Interface)] out IShellItem ppsi);
    void AddPlace([In, MarshalAs(UnmanagedType.Interface)] IShellItem psi, int fdap);
    void SetDefaultExtension([In, MarshalAs(UnmanagedType.LPWStr)] string pszDefaultExtension);
    void Close(int hr);
    void SetClientGuid([In] ref Guid guid);
    void ClearClientData();
    void SetFilter(IntPtr pFilter);
  }

  [ComImport, Guid("43826D1E-E718-42EE-BC55-A1E261C37BFE"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  private interface IShellItem {
    void BindToHandler(IntPtr pbc, [In] ref Guid bhid, [In] ref Guid riid, out IntPtr ppv);
    void GetParent([MarshalAs(UnmanagedType.Interface)] out IShellItem ppsi);
    void GetDisplayName([In] uint sigdnName, [MarshalAs(UnmanagedType.LPWStr)] out string ppszName);
    void GetAttributes(uint sfgaoMask, out uint psfgaoAttribs);
    void Compare([In, MarshalAs(UnmanagedType.Interface)] IShellItem psi, uint hint, out int piOrder);
  }

  public static string Pick(string title, string initialPath) {
    IFileDialog dialog = null;
    try {
      dialog = (IFileDialog)new FileOpenDialogRCW();
      uint options;
      dialog.GetOptions(out options);
      // FOS_PICKFOLDERS (0x20) | FOS_FORCEFILESYSTEM (0x40) | FOS_PATHMUSTEXIST (0x800)
      dialog.SetOptions(options | 0x20u | 0x40u | 0x800u);
      if (!string.IsNullOrEmpty(title)) {
        dialog.SetTitle(title);
      }
      if (!string.IsNullOrEmpty(initialPath)) {
        IShellItem folderItem;
        Guid shellItemGuid = new Guid("43826D1E-E718-42EE-BC55-A1E261C37BFE");
        if (SHCreateItemFromParsingName(initialPath, IntPtr.Zero, ref shellItemGuid, out folderItem) == 0 && folderItem != null) {
          dialog.SetFolder(folderItem);
          Marshal.ReleaseComObject(folderItem);
        }
      }
      IntPtr owner = GetForegroundWindow();
      int hr = dialog.Show(owner);
      if (hr == unchecked((int)0x800704C7)) {
        return ""; // ERROR_CANCELLED
      }
      if (hr != 0) {
        Marshal.ThrowExceptionForHR(hr);
      }
      IShellItem result;
      dialog.GetResult(out result);
      if (result == null) return "";
      try {
        string selectedPath;
        result.GetDisplayName(0x80058000u, out selectedPath); // SIGDN_FILESYSPATH
        return selectedPath ?? "";
      } finally {
        Marshal.ReleaseComObject(result);
      }
    } finally {
      if (dialog != null) Marshal.ReleaseComObject(dialog);
    }
  }
}
`

function pickWindowsShell() {
  const candidates = [
    'C:\\Program Files\\PowerShell\\7\\pwsh.exe',
    'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
  ]
  for (const candidate of candidates) {
    try {
      if (existsSync(candidate)) return candidate
    } catch {
      /* keep looking */
    }
  }
  return 'powershell'
}

export function normalizeInitialDirectory(rawPath) {
  const text = String(rawPath || '').trim()
  if (!text || /\{\{[^}]+\}\}/.test(text)) return ''
  try {
    const resolved = path.resolve(text)
    if (existsSync(resolved)) {
      const stat = statSync(resolved)
      return stat.isDirectory() ? resolved : path.dirname(resolved)
    }
    const parent = path.dirname(resolved)
    if (parent && parent !== resolved && existsSync(parent)) return parent
  } catch {
    /* ignore invalid initial path */
  }
  return ''
}

export function buildWindowsPickerScript(options = {}) {
  const title = String(options.title || '选择文件夹').slice(0, 120)
  const initialPath = normalizeInitialDirectory(options.initialPath)
  const dryRun = options.dryRun === true
  const escapedTitle = title.replace(/'/g, "''")
  const escapedInitial = initialPath.replace(/'/g, "''")
  return [
    '[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)',
    "$ErrorActionPreference = 'Stop'",
    `$title = '${escapedTitle}'`,
    `$initial = '${escapedInitial}'`,
    'try {',
    '  if (-not ("DshNativeFolderPicker" -as [type])) {',
    "    Add-Type -TypeDefinition @'\n" + WIN_PICKER_CS.trim() + "\n'@",
    '  }',
    dryRun
      ? '  [Console]::WriteLine("READY")'
      : '  $picked = [DshNativeFolderPicker]::Pick($title, $initial)\n  [Console]::WriteLine($picked)',
    '} catch {',
    dryRun
      ? '  throw'
      : [
          '  Add-Type -AssemblyName System.Windows.Forms',
          '  $dlg = New-Object System.Windows.Forms.FolderBrowserDialog',
          '  $dlg.Description = $title',
          '  if ($initial) { $dlg.SelectedPath = $initial }',
          '  $dlg.ShowNewFolderButton = $true',
          '  $res = $dlg.ShowDialog()',
          '  if ($res -eq [System.Windows.Forms.DialogResult]::OK) { [Console]::WriteLine($dlg.SelectedPath) }',
        ].join('\n'),
    '}',
  ].join('\n')
}

function runCommand(cmd, args, timeoutMs = PICKER_TIMEOUT_MS) {
  return new Promise((resolve) => {
    try {
      execFile(
        cmd,
        args,
        { windowsHide: true, timeout: timeoutMs, maxBuffer: 1024 * 1024, encoding: 'utf8' },
        (error, stdout, stderr) => {
          resolve({ error, stdout: String(stdout || ''), stderr: String(stderr || '') })
        },
      )
    } catch (error) {
      resolve({ error, stdout: '', stderr: String((error && error.message) || error) })
    }
  })
}

/**
 * Open a native OS directory selection dialog and return the chosen path.
 * Never throws; always resolves to `{ ok, path, cancelled?, error? }`.
 */
export async function pickDirectory(options = {}) {
  const title = String(options.title || '选择文件夹').slice(0, 120)
  const initialPath = normalizeInitialDirectory(options.initialPath)

  if (process.platform === 'win32') {
    const shell = pickWindowsShell()
    const script = buildWindowsPickerScript({ title, initialPath })
    const encoded = Buffer.from(script, 'utf16le').toString('base64')
    const { error, stdout, stderr } = await runCommand(shell, [
      '-NoProfile',
      '-NonInteractive',
      '-STA',
      '-ExecutionPolicy',
      'Bypass',
      '-EncodedCommand',
      encoded,
    ])
    if (error) {
      const msg = String(stderr || (error && error.message) || '无法打开文件夹选择窗口').trim()
      return { ok: false, path: '', error: msg.slice(0, 240) }
    }
    const chosen = stdout
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean)
      .pop()
    if (!chosen) return { ok: true, cancelled: true, path: '' }
    return { ok: true, cancelled: false, path: chosen }
  }

  if (process.platform === 'darwin') {
    const esc = title.replace(/"/g, '\\"')
    const initClause = initialPath ? ` default location POSIX file "${initialPath.replace(/"/g, '\\"')}"` : ''
    const { error, stdout } = await runCommand('osascript', [
      '-e',
      `POSIX path of (choose folder with prompt "${esc}"${initClause})`,
    ])
    if (error) {
      if (String(error.message || '').includes('-128')) return { ok: true, cancelled: true, path: '' }
      return { ok: false, path: '', error: '无法打开文件夹选择窗口' }
    }
    const chosen = stdout.trim().replace(/\/+$/, '')
    return chosen ? { ok: true, cancelled: false, path: chosen } : { ok: true, cancelled: true, path: '' }
  }

  // Linux best-effort (zenity -> kdialog)
  const zenityArgs = ['--file-selection', '--directory', `--title=${title}`]
  if (initialPath) zenityArgs.push(`--filename=${initialPath}/`)
  const z = await runCommand('zenity', zenityArgs)
  if (!z.error) {
    const chosen = z.stdout.trim()
    return chosen ? { ok: true, cancelled: false, path: chosen } : { ok: true, cancelled: true, path: '' }
  }
  if (z.error && z.error.code === 1) return { ok: true, cancelled: true, path: '' }
  const k = await runCommand('kdialog', ['--getexistingdirectory', initialPath || '.', '--title', title])
  if (!k.error) {
    const chosen = k.stdout.trim()
    return chosen ? { ok: true, cancelled: false, path: chosen } : { ok: true, cancelled: true, path: '' }
  }
  return { ok: false, path: '', error: '当前系统不支持原生文件夹浏览窗，请手动输入路径' }
}
