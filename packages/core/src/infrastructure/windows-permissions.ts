import { execFile } from 'node:child_process'
import { lstat } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { promisify } from 'node:util'

const run = promisify(execFile)

export function windowsPowerShellEnvironment(environment: NodeJS.ProcessEnv = process.env) {
  return Object.fromEntries(
    Object.entries(environment).filter(([name]) => name.toLowerCase() !== 'psmodulepath'),
  )
}

const checkPermissions = Buffer.from(
  `
$ErrorActionPreference = 'Stop'
$trusted = @([System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value, 'S-1-5-18', 'S-1-5-32-544')

function Assert-PrivateItem($item) {
    if ($item.Attributes -band [System.IO.FileAttributes]::ReparsePoint) {
        throw 'Registry paths must not contain reparse points'
    }
    $acl = Get-Acl -LiteralPath $item.FullName
    $descriptor = [System.Security.AccessControl.RawSecurityDescriptor]::new($acl.GetSecurityDescriptorBinaryForm(), 0)
    if ($null -eq $descriptor.DiscretionaryAcl -or $trusted -notcontains $descriptor.Owner.Value) {
        throw 'Registry path has an unrestricted DACL or an unexpected owner'
    }
    foreach ($ace in $descriptor.DiscretionaryAcl) {
        if ($ace -isnot [System.Security.AccessControl.QualifiedAce]) {
            throw 'Registry path has an unsupported access rule'
        }
        if ($ace.AceQualifier -eq [System.Security.AccessControl.AceQualifier]::AccessDenied) {
            continue
        }
        $sid = $ace.SecurityIdentifier.Value
        $creatorOwnerTemplate = $sid -eq 'S-1-3-0' -and ($ace.AceFlags -band [System.Security.AccessControl.AceFlags]::InheritOnly)
        if ($ace.AceQualifier -ne [System.Security.AccessControl.AceQualifier]::AccessAllowed -or
            ($trusted -notcontains $sid -and -not $creatorOwnerTemplate)) {
            throw 'Registry path grants access to another account or group'
        }
    }
}

function Assert-PrivateTree($item) {
    Assert-PrivateItem $item
    if ($item.PSIsContainer) {
        foreach ($child in Get-ChildItem -LiteralPath $item.FullName -Force) {
            Assert-PrivateTree $child
        }
    }
}

$directory = Get-Item -LiteralPath $env:RELAY_WINDOWS_PRIVATE_PATH -Force
if (-not $directory.PSIsContainer) {
    throw 'Expected a directory'
}
Assert-PrivateItem $directory
if ($env:RELAY_WINDOWS_CHECK_STORE -eq '1') {
    foreach ($entry in Get-ChildItem -LiteralPath $directory.FullName -Force) {
        if ($entry.Name -in @('registry.json', '.relay.lock', 'store')) {
            Assert-PrivateTree $entry
        }
    }
}
`,
  'utf16le',
).toString('base64')

export async function assertPrivateWindowsDirectory(directory: string, checkStore = false) {
  if (process.platform !== 'win32') return

  let existing = directory
  try {
    for (;;) {
      try {
        await lstat(existing)
        break
      } catch (error) {
        if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error
        const parent = dirname(existing)
        if (parent === existing) throw error
        existing = parent
      }
    }
    const powershell = join(
      process.env.SystemRoot || 'C:\\Windows',
      'System32/WindowsPowerShell/v1.0/powershell.exe',
    )
    await run(powershell, ['-NoProfile', '-NonInteractive', '-EncodedCommand', checkPermissions], {
      windowsHide: true,
      env: {
        ...windowsPowerShellEnvironment(),
        RELAY_WINDOWS_PRIVATE_PATH: existing,
        RELAY_WINDOWS_CHECK_STORE: checkStore && existing === directory ? '1' : '0',
      },
    })
  } catch (cause) {
    throw new Error(
      'RelayJS requires a private Windows directory. Use your user profile or restrict access to your account, SYSTEM, and Administrators.',
      { cause },
    )
  }
}
