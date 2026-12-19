import {createHash} from 'node:crypto';
import {constants, createReadStream, createWriteStream} from 'node:fs';
import {access, chmod, mkdir, mkdtemp, rename, rm} from 'node:fs/promises';
import {homedir} from 'node:os';
import {dirname, isAbsolute, join} from 'node:path';
import {pipeline} from 'node:stream/promises';
import {createGunzip} from 'node:zlib';

export const DEFAULT_RELEASE_BASE = 'https://github.com/cl1107/vscode-db/releases/download';

export type SidecarOs = 'macos' | 'linux' | 'windows';
export type SidecarArch = 'aarch64' | 'x86_64';

export type SupportedPlatformTarget = {
  supported: true;
  os: SidecarOs;
  arch: SidecarArch;
  rid: string;
  asset: string;
  checksumAsset: string;
  binaryName: string;
};

export type UnsupportedPlatformTarget = {
  supported: false;
  reason: string;
};

export type PlatformTarget = SupportedPlatformTarget | UnsupportedPlatformTarget;

export type SidecarResolution =
  | {kind: 'found'; path: string; source: 'configured' | 'bundled' | 'storage' | 'legacy'}
  | {kind: 'configured-invalid'; path: string; reason: string}
  | {kind: 'unsupported'; reason: string}
  | {kind: 'missing'; targetPath: string; target: SupportedPlatformTarget};

export type DownloadProgress =
  | {phase: 'checksum'}
  | {phase: 'downloading'; receivedBytes: number; totalBytes?: number}
  | {phase: 'verifying'}
  | {phase: 'extracting'};

export type SidecarInstallErrorCode =
  | 'unsupported'
  | 'configured-invalid'
  | 'invalid-mirror'
  | 'network'
  | 'checksum'
  | 'cancelled'
  | 'fs';

export class SidecarInstallError extends Error {
  constructor(
    public readonly code: SidecarInstallErrorCode,
    message: string,
    options?: {cause?: unknown}
  ) {
    super(message, options);
    this.name = 'SidecarInstallError';
  }
}

export function resolvePlatformTarget(options: {
  platform?: NodeJS.Platform;
  arch?: string;
  version: string;
}): PlatformTarget {
  const platform = options.platform ?? process.platform;
  const rawArch = options.arch ?? process.arch;

  let os: SidecarOs;
  let ridOs: string;
  if (platform === 'darwin') {
    os = 'macos';
    ridOs = 'osx';
  } else if (platform === 'linux') {
    os = 'linux';
    ridOs = 'linux';
  } else if (platform === 'win32') {
    os = 'windows';
    ridOs = 'win';
  } else {
    return {
      supported: false,
      reason: `Unsupported operating system "${platform}". VS Code DB server v${options.version} supports macOS, Linux, and Windows (arm64/x64).`
    };
  }

  let arch: SidecarArch;
  let ridArch: string;
  if (rawArch === 'arm64' || rawArch === 'aarch64') {
    arch = 'aarch64';
    ridArch = 'arm64';
  } else if (rawArch === 'x64' || rawArch === 'x86_64' || rawArch === 'amd64') {
    arch = 'x86_64';
    ridArch = 'x64';
  } else {
    return {
      supported: false,
      reason: `Unsupported CPU architecture "${rawArch}". VS Code DB server v${options.version} supports arm64 and x64.`
    };
  }

  const binaryName = os === 'windows' ? 'vscode-db-server.exe' : 'vscode-db-server';
  const asset = `vscode-db-server-${os}-${arch}.gz`;
  return {
    supported: true,
    os,
    arch,
    rid: `${ridOs}-${ridArch}`,
    asset,
    checksumAsset: `${asset}.sha256`,
    binaryName
  };
}

export function storageBinaryPath(storageDir: string, version: string, target: SupportedPlatformTarget): string {
  return join(storageDir, 'bin', `v${version}`, `${target.os}-${target.arch}`, target.binaryName);
}

export function bundledBinaryPath(extensionPath: string, version: string, target: SupportedPlatformTarget): string {
  return join(extensionPath, 'bin', `v${version}`, `${target.os}-${target.arch}`, target.binaryName);
}

export function legacyBinaryPath(version: string, target: SupportedPlatformTarget, home = homedir()): string {
  return join(home, '.local', 'share', 'vscode-db', `v${version}`, `${target.os}-${target.arch}`, target.binaryName);
}

async function isExecutable(filePath: string): Promise<boolean> {
  try {
    await access(filePath, process.platform === 'win32' ? constants.R_OK : constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export async function findExistingSidecar(options: {
  version: string;
  storageDir: string;
  configuredPath?: string;
  extensionPath?: string;
  homeDir?: string;
  platform?: NodeJS.Platform;
  arch?: string;
}): Promise<SidecarResolution> {
  const configured = options.configuredPath?.trim();
  if (configured) {
    if (!isAbsolute(configured)) {
      return {
        kind: 'configured-invalid',
        path: configured,
        reason: 'VS Code DB: Server Path must be an absolute path.'
      };
    }
    if (await isExecutable(configured)) {
      return {kind: 'found', path: configured, source: 'configured'};
    }
    return {
      kind: 'configured-invalid',
      path: configured,
      reason: `Configured vscode-db-server was not found or is not executable: ${configured}`
    };
  }

  const target = resolvePlatformTarget({
    platform: options.platform,
    arch: options.arch,
    version: options.version
  });
  if (!target.supported) {
    return {kind: 'unsupported', reason: target.reason};
  }

  const candidates: {path: string; source: 'bundled' | 'storage' | 'legacy'}[] = [];
  if (options.extensionPath) {
    candidates.push({path: bundledBinaryPath(options.extensionPath, options.version, target), source: 'bundled'});
  }
  const managedPath = storageBinaryPath(options.storageDir, options.version, target);
  candidates.push({path: managedPath, source: 'storage'});
  candidates.push({path: legacyBinaryPath(options.version, target, options.homeDir), source: 'legacy'});

  for (const candidate of candidates) {
    if (await isExecutable(candidate.path)) {
      return {kind: 'found', path: candidate.path, source: candidate.source};
    }
  }

  return {kind: 'missing', targetPath: managedPath, target};
}

function isAllowedMirrorUrl(raw: string): boolean {
  try {
    const url = new URL(raw);
    if (url.protocol === 'https:') return true;
    if (url.protocol === 'http:' && (url.hostname === '127.0.0.1' || url.hostname === 'localhost')) return true;
    return false;
  } catch {
    return false;
  }
}

export function buildDownloadUrls(options: {
  version: string;
  target: SupportedPlatformTarget;
  mirrorBaseUrl?: string;
}): {assetUrl: string; checksumUrl: string} {
  const tag = `v${options.version}`;
  const defaultAssetUrl = `${DEFAULT_RELEASE_BASE}/${tag}/${options.target.asset}`;
  const defaultChecksumUrl = `${DEFAULT_RELEASE_BASE}/${tag}/${options.target.checksumAsset}`;
  const mirror = options.mirrorBaseUrl?.trim();
  if (!mirror) {
    return {assetUrl: defaultAssetUrl, checksumUrl: defaultChecksumUrl};
  }

  if (mirror.includes('{url}')) {
    const assetUrl = mirror.replaceAll('{url}', defaultAssetUrl);
    const checksumUrl = mirror.replaceAll('{url}', defaultChecksumUrl);
    if (!isAllowedMirrorUrl(assetUrl) || !isAllowedMirrorUrl(checksumUrl)) {
      throw new SidecarInstallError('invalid-mirror', 'VS Code DB: Download Mirror must resolve to a valid HTTPS URL.');
    }
    return {assetUrl, checksumUrl};
  }

  const trimmed = mirror.replace(/\/+$/, '');
  const assetUrl = `${trimmed}/${options.target.asset}`;
  const checksumUrl = `${trimmed}/${options.target.checksumAsset}`;
  if (!isAllowedMirrorUrl(assetUrl) || !isAllowedMirrorUrl(checksumUrl)) {
    throw new SidecarInstallError('invalid-mirror', 'VS Code DB: Download Mirror must be a valid HTTPS URL.');
  }
  return {assetUrl, checksumUrl};
}

export function parseSha256(text: string): string {
  const token = text.trim().split(/\s+/)[0] ?? '';
  if (!/^[0-9a-f]{64}$/i.test(token)) {
    throw new SidecarInstallError('checksum', 'Invalid SHA-256 checksum file returned by download server.');
  }
  return token.toLowerCase();
}

function isAbortError(error: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) return true;
  return error instanceof Error && error.name === 'AbortError';
}

async function fetchWithTimeout(
  url: string,
  options: {fetchImpl: typeof fetch; signal?: AbortSignal; timeoutMs: number}
): Promise<Response> {
  const controller = new AbortController();
  let timedOut = false;
  const onParentAbort = () => controller.abort();
  if (options.signal) {
    if (options.signal.aborted) {
      throw new SidecarInstallError('cancelled', 'Database server download was cancelled.');
    }
    options.signal.addEventListener('abort', onParentAbort, {once: true});
  }
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, options.timeoutMs);

  try {
    const response = await options.fetchImpl(url, {
      redirect: 'follow',
      signal: controller.signal,
      headers: {'User-Agent': 'vscode-db'}
    });
    if (!response.ok) {
      throw new SidecarInstallError(
        'network',
        `Download failed (HTTP ${String(response.status)} ${response.statusText}) for ${url}.`
      );
    }
    return response;
  } catch (error) {
    if (error instanceof SidecarInstallError) throw error;
    if (timedOut) {
      throw new SidecarInstallError('network', `Download timed out while fetching ${url}.`, {cause: error});
    }
    if (isAbortError(error, options.signal)) {
      throw new SidecarInstallError('cancelled', 'Database server download was cancelled.', {cause: error});
    }
    const detail = error instanceof Error ? error.message : String(error);
    throw new SidecarInstallError('network', `Network error while downloading database server: ${detail}`, {cause: error});
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener('abort', onParentAbort);
  }
}

export async function downloadSidecar(options: {
  version: string;
  targetPath: string;
  target: SupportedPlatformTarget;
  mirrorBaseUrl?: string;
  signal?: AbortSignal;
  onProgress?: (progress: DownloadProgress) => void;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}): Promise<string> {
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const timeoutMs = options.timeoutMs ?? 60_000;
  const {assetUrl, checksumUrl} = buildDownloadUrls({
    version: options.version,
    target: options.target,
    mirrorBaseUrl: options.mirrorBaseUrl
  });

  const destDir = dirname(options.targetPath);
  await mkdir(destDir, {recursive: true, mode: 0o755});
  const tempDir = await mkdtemp(join(destDir, '.download-'));

  try {
    options.onProgress?.({phase: 'checksum'});
    const checksumResponse = await fetchWithTimeout(checksumUrl, {
      fetchImpl,
      signal: options.signal,
      timeoutMs: Math.min(timeoutMs, 20_000)
    });
    const expectedHash = parseSha256(await checksumResponse.text());

    options.onProgress?.({phase: 'downloading', receivedBytes: 0});
    const assetResponse = await fetchWithTimeout(assetUrl, {
      fetchImpl,
      signal: options.signal,
      timeoutMs
    });
    if (!assetResponse.body) {
      throw new SidecarInstallError('network', `Empty response body for ${assetUrl}.`);
    }

    const totalHeader = assetResponse.headers.get('content-length');
    const parsedTotal = totalHeader ? Number(totalHeader) : NaN;
    const totalBytes = Number.isFinite(parsedTotal) && parsedTotal > 0 ? parsedTotal : undefined;

    const archivePath = join(tempDir, options.target.asset);
    const hash = createHash('sha256');
    const fileStream = createWriteStream(archivePath, {mode: 0o600});
    let receivedBytes = 0;

    try {
      const reader = assetResponse.body.getReader();
      try {
        while (true) {
          if (options.signal?.aborted) {
            await reader.cancel();
            throw new SidecarInstallError('cancelled', 'Database server download was cancelled.');
          }
          const {done, value} = await reader.read();
          if (done) break;
          if (!value) continue;
          receivedBytes += value.byteLength;
          hash.update(value);
          if (!fileStream.write(value)) {
            await new Promise<void>((resolve, reject) => {
              fileStream.once('drain', resolve);
              fileStream.once('error', reject);
            });
          }
          options.onProgress?.({phase: 'downloading', receivedBytes, totalBytes});
        }
      } finally {
        reader.releaseLock();
      }
      await new Promise<void>((resolve, reject) => {
        fileStream.end((err?: Error | null) => (err ? reject(err) : resolve()));
      });
    } catch (error) {
      fileStream.destroy();
      if (error instanceof SidecarInstallError) throw error;
      if (isAbortError(error, options.signal)) {
        throw new SidecarInstallError('cancelled', 'Database server download was cancelled.', {cause: error});
      }
      const detail = error instanceof Error ? error.message : String(error);
      throw new SidecarInstallError('network', `Failed while receiving server archive: ${detail}`, {cause: error});
    }

    options.onProgress?.({phase: 'verifying'});
    const actualHash = hash.digest('hex');
    if (actualHash !== expectedHash) {
      throw new SidecarInstallError(
        'checksum',
        `SHA-256 mismatch for ${options.target.asset}. Expected ${expectedHash.slice(0, 12)}…, got ${actualHash.slice(0, 12)}….`
      );
    }

    options.onProgress?.({phase: 'extracting'});
    const extractedPath = join(tempDir, options.target.binaryName);
    try {
      await pipeline(
        createReadStream(archivePath),
        createGunzip(),
        createWriteStream(extractedPath, {mode: 0o755})
      );
      if (process.platform !== 'win32') await chmod(extractedPath, 0o755);
      await rename(extractedPath, options.targetPath);
    } catch (error) {
      if (error instanceof SidecarInstallError) throw error;
      const detail = error instanceof Error ? error.message : String(error);
      throw new SidecarInstallError('fs', `Failed to extract or install server binary: ${detail}`, {cause: error});
    }

    return options.targetPath;
  } finally {
    await rm(tempDir, {recursive: true, force: true}).catch(() => {});
  }
}

export class SidecarProvisioner {
  #inflight: Promise<string> | undefined;

  async runSingleFlight(fn: () => Promise<string>): Promise<string> {
    if (this.#inflight) return this.#inflight;
    const promise = fn().finally(() => {
      if (this.#inflight === promise) this.#inflight = undefined;
    });
    this.#inflight = promise;
    return promise;
  }
}
