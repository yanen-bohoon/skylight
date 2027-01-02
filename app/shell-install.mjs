import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { realpathSync, readFileSync } from 'node:fs';
import { ProjectRegistry } from '../host/project-registry.js';

export const payload = fileURLToPath(new URL('../', import.meta.url)).slice(0, -1);
const runtime = join(payload, 'runtime', 'node.exe');
const registry = join(payload, 'projects.json');
export const packaged = process.platform === 'win32' && process.arch === 'x64'
  && process.execPath.toLowerCase() === runtime.toLowerCase();

// Treat the entire locally deployed tree as one trust boundary. Reject links
// before descending, and do not accept user-owned files even with a read-only DACL.
const verify = String.raw`
$ErrorActionPreference = 'Stop'
$trusted = @('S-1-5-18','S-1-5-32-544','S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464')
function Assert-ProtectedItem($item, $ancestor) {
  if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'link' }
  $acl = Get-Acl -LiteralPath $item.FullName
  if ($acl.GetOwner([Security.Principal.SecurityIdentifier]).Value -notin $trusted) { throw 'owner' }
  $sd = [Security.AccessControl.RawSecurityDescriptor]::new($acl.GetSecurityDescriptorBinaryForm(),0)
  if ($null -eq $sd.DiscretionaryAcl) { throw 'null dacl' }
  foreach ($ace in $sd.DiscretionaryAcl) {
    if ([int]$ace.AceFlags -band 8) { continue }
    if ($ace.AceType -eq 'AccessDenied') { continue }
    if ($ace.AceType -ne 'AccessAllowed') { throw 'unknown ace' }
    if ($ace.SecurityIdentifier.Value -in $trusted) { continue }
    $mask = 0x500d0156
    if ($ancestor) { $mask = 0x500d0140 }
    if ([int]$ace.AccessMask -band $mask) { throw 'writable' }
  }
}
$dir = Get-Item -Force -LiteralPath ([Environment]::CurrentDirectory)
$parents = @()
for ($p = $dir.Parent; $null -ne $p; $p = $p.Parent) { $parents = @($p) + $parents }
foreach ($p in $parents) { Assert-ProtectedItem $p $true }
function Assert-ProtectedTree($item) {
  Assert-ProtectedItem $item $false
  if ($item.PSIsContainer) {
    foreach ($child in Get-ChildItem -LiteralPath $item.FullName -Force) { Assert-ProtectedTree $child }
  }
}
Assert-ProtectedTree $dir
'protected'
`;

export async function protectedProjects() {
  if (!packaged || !/^C:\\/i.test(payload) || realpathSync.native(payload) !== payload
      || realpathSync.native(runtime) !== runtime) throw new Error('untrusted installation');
  const { stdout } = await promisify(execFile)(
    'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
    ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(verify, 'utf16le').toString('base64')],
    { cwd: payload, windowsHide: true, timeout: 120000, env: {
      SystemRoot: 'C:\\Windows', PSModulePath: 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\Modules',
    } });
  if (stdout.trim() !== 'protected') throw new Error('untrusted installation');
  if (realpathSync.native(registry) !== registry) throw new Error('untrusted registry');
  const bytes = readFileSync(registry);
  const store = new ProjectRegistry({ documentStore: {
    read: () => JSON.parse(bytes.toString('utf8')), write() { throw new Error('read only'); },
  } });
  const rows = Object.freeze((await store.list()).map(({ key, name, folders }) =>
    Object.freeze({ key, name, folders: Object.freeze(folders) })));
  return { rows, current: () => bytes.equals(readFileSync(registry)) };
}
