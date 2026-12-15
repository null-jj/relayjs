import { execFile } from 'node:child_process'

export type DialogKind = 'folder' | 'open' | 'save' | 'password'
export type DialogProvider = (kind: DialogKind, signal: AbortSignal) => Promise<string | undefined>

// Values supplied by users are never inserted into a script or shell command.
export function dialogCommand(kind: DialogKind, platform = process.platform): [string, string[]] {
  if (platform === 'darwin') {
    const commands = {
      folder: 'POSIX path of (choose folder with prompt "Choose registry directory")',
      open: 'POSIX path of (choose file with prompt "Choose file")',
      save: 'POSIX path of (choose file name with prompt "Save a new file")',
      password:
        'text returned of (display dialog "Backup passphrase (at least 12 characters)" default answer "" with hidden answer buttons {"Cancel", "OK"} default button "OK")',
    }
    return ['/usr/bin/osascript', ['-e', commands[kind]]]
  }
  if (platform === 'win32') {
    const dialog =
      kind === 'folder'
        ? '$d=New-Object System.Windows.Forms.FolderBrowserDialog;if($d.ShowDialog() -eq "OK"){$d.SelectedPath}else{exit 1}'
        : kind === 'password'
          ? '$f=New-Object System.Windows.Forms.Form;$f.Text="Backup passphrase (12+ characters)";$f.Width=440;$f.Height=150;$t=New-Object System.Windows.Forms.TextBox;$t.UseSystemPasswordChar=$true;$t.Left=15;$t.Top=15;$t.Width=390;$f.Controls.Add($t);$b=New-Object System.Windows.Forms.Button;$b.Text="OK";$b.DialogResult=[System.Windows.Forms.DialogResult]::OK;$b.Left=320;$b.Top=50;$f.Controls.Add($b);$f.AcceptButton=$b;if($f.ShowDialog() -eq "OK"){$t.Text}else{exit 1}'
          : `$d=New-Object System.Windows.Forms.${kind === 'open' ? 'Open' : 'Save'}FileDialog;${kind === 'save' ? '$d.OverwritePrompt=$true;' : ''}if($d.ShowDialog() -eq "OK"){$d.FileName}else{exit 1}`
    return [
      'powershell.exe',
      [
        '-NoLogo',
        '-NoProfile',
        '-NonInteractive',
        '-STA',
        '-Command',
        '[Console]::OutputEncoding=[System.Text.UTF8Encoding]::new();Add-Type -AssemblyName System.Windows.Forms;' +
          dialog,
      ],
    ]
  }
  const args =
    kind === 'password'
      ? ['--password', '--title=Backup passphrase (12+ characters)']
      : [
          '--file-selection',
          ...(kind === 'folder'
            ? ['--directory']
            : kind === 'save'
              ? ['--save', '--confirm-overwrite']
              : []),
          '--title=RelayJS',
        ]
  return ['zenity', args]
}

export const nativeDialog: DialogProvider = async (kind, signal) => {
  const [file, args] = dialogCommand(kind)
  return new Promise((resolve, reject) => {
    execFile(
      file,
      args,
      { signal, encoding: 'utf8', maxBuffer: 8192, windowsHide: true },
      (error, stdout, stderr) => {
        if (signal.aborted) return reject(signal.reason)
        if (error) {
          if ('code' in error && (error.code === 1 || error.code === 130 || error.code === 256))
            return resolve(undefined)
          if (process.platform === 'darwin' && stderr.includes('(-128)')) return resolve(undefined)
          return reject(
            new Error(
              process.platform === 'linux'
                ? 'Native dialogs require Zenity. Install zenity or enter the path manually.'
                : 'The native dialog could not be opened.',
            ),
          )
        }
        const value = stdout.replace(/\r?\n$/, '')
        if (value.includes('\0') || Buffer.byteLength(value) > 1800)
          return reject(new Error('Dialog value exceeds the supported length'))
        resolve(value || undefined)
      },
    )
  })
}
