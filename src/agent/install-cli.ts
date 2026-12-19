import { constants, promises as fs } from 'node:fs';
import { homedir, userInfo } from 'node:os';
import { dirname, join } from 'node:path';
import { randomUUID } from 'node:crypto';
import * as vscode from 'vscode';
import { agentSupported } from './protocol';

const signature = '#!/usr/bin/env node\n/* vscode-db managed CLI */\n';
const windows = process.platform === 'win32';
const destination = () => windows
  ? join(userInfo().homedir, 'AppData', 'Local', 'vscode-db', 'bin', 'vscode-db.cjs')
  : join(homedir(), '.local', 'bin', 'vscode-db');
const canInstall = () => agentSupported && !vscode.env.remoteName && vscode.workspace.isTrusted;

async function installedBundle(target: string): Promise<Buffer | undefined> {
  try {
    if (windows) {
      const entry = await fs.lstat(target);
      if (!entry.isFile() || entry.nlink !== 1) throw new Error('The destination is not a managed VS Code DB CLI.');
    }
    const file = await fs.open(target, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stat = await file.stat();
      if (!stat.isFile() || (!windows && stat.uid !== process.getuid?.()) || stat.size > 12 * 1024 * 1024) {
        throw new Error('The destination is not a managed VS Code DB CLI.');
      }
      const existing = await file.readFile();
      if (!existing.subarray(0, signature.length).equals(Buffer.from(signature))) {
        throw new Error('The destination already exists and is not a managed VS Code DB CLI.');
      }
      return existing;
    } finally {
      await file.close();
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

export async function installCliBundle(source: string, target: string, onlyRefresh: boolean): Promise<void> {
  const existing = await installedBundle(target);
  if (!existing && onlyRefresh) return;
  const bundle = await fs.readFile(source);
  if (!bundle.subarray(0, signature.length).equals(Buffer.from(signature))) {
    throw new Error('The bundled CLI is missing its managed executable header.');
  }
  if (onlyRefresh && existing?.equals(bundle)) return;

  const directory = dirname(target);
  await fs.mkdir(directory, { recursive: true, mode: 0o700 });
  const owner = await fs.stat(directory);
  const safe = windows ? (await fs.realpath(directory)).toLowerCase() === directory.toLowerCase()
    : owner.uid === process.getuid?.() && (owner.mode & 0o022) === 0;
  if (!owner.isDirectory() || !safe) {
    throw new Error('The CLI installation directory must be owned by you and not writable by other users.');
  }
  const temporary = join(directory, `.vscode-db-${randomUUID()}`);
  try {
    await fs.writeFile(temporary, bundle, { flag: 'wx', mode: 0o700 });
    if (!windows) await fs.chmod(temporary, 0o700);
    if (existing) {
      const present = await installedBundle(target);
      if (!present?.equals(existing)) throw new Error('The destination changed during installation.');
      await fs.rename(temporary, target);
    } else {
      // Create a new launcher without overwriting an existing name, including a symlink.
      await fs.link(temporary, target);
    }
  } finally {
    await fs.rm(temporary, { force: true });
  }
}

const bundledEntry = (context: vscode.ExtensionContext) =>
  vscode.Uri.joinPath(context.extensionUri, 'dist', 'vscode-db.js').fsPath;

export async function installAgentCli(context: vscode.ExtensionContext): Promise<void> {
  if (!canInstall()) {
    await vscode.window.showWarningMessage('VS Code DB: CLI installation requires a trusted local window.');
    return;
  }
  try {
    await installCliBundle(bundledEntry(context), destination(), false);
    await vscode.window.showInformationMessage(windows
      ? `VS Code DB CLI installed. Run node "${destination()}" --help with Node.js 20+.`
      : `VS Code DB CLI installed to ${destination()}. Add ~/.local/bin to PATH or run it by absolute path; Node.js 20+ is required.`);
  } catch (error) {
    await vscode.window.showErrorMessage(`VS Code DB: could not install CLI. ${(error as Error).message}`);
  }
}

export async function refreshInstalledAgentCli(context: vscode.ExtensionContext): Promise<void> {
  if (canInstall()) await installCliBundle(bundledEntry(context), destination(), true);
}
