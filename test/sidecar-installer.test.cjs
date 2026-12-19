const test = require('node:test');
const assert = require('node:assert/strict');
const {createHash} = require('node:crypto');
const {chmod, mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile} = require('node:fs/promises');
const {tmpdir} = require('node:os');
const {join} = require('node:path');
const {gzipSync} = require('node:zlib');

const {
  SidecarInstallError,
  SidecarProvisioner,
  buildDownloadUrls,
  bundledBinaryPath,
  downloadSidecar,
  findExistingSidecar,
  legacyBinaryPath,
  parseSha256,
  resolvePlatformTarget,
  storageBinaryPath
} = require('../dist/sidecar-installer.js');
const {Sidecar} = require('../dist/sidecar.js');

async function withTempDir(fn) {
  const dir = await mkdtemp(join(tmpdir(), 'vscode-db-installer-test-'));
  try {
    return await fn(dir);
  } finally {
    await rm(dir, {recursive: true, force: true});
  }
}

async function createExecutable(filePath, content = '#!/bin/sh\necho ok\n') {
  await mkdir(join(filePath, '..'), {recursive: true});
  await writeFile(filePath, content, 'utf8');
  await chmod(filePath, 0o755);
}

function createMemoryFetch(routes) {
  return async (input, init) => {
    const url = typeof input === 'string' ? input : input.toString();
    if (init?.signal?.aborted) {
      const err = new Error('The operation was aborted.');
      err.name = 'AbortError';
      throw err;
    }
    const entry = routes[url];
    if (!entry) {
      return new Response('not found', {status: 404, statusText: 'Not Found'});
    }
    const body = typeof entry.body === 'string' ? Buffer.from(entry.body, 'utf8') : entry.body;
    const stream = new ReadableStream({
      start(controller) {
        const half = Math.max(1, Math.floor(body.length / 2));
        controller.enqueue(new Uint8Array(body.subarray(0, half)));
        if (half < body.length) controller.enqueue(new Uint8Array(body.subarray(half)));
        controller.close();
      }
    });
    return new Response(stream, {
      status: entry.status ?? 200,
      headers: {'Content-Length': String(body.length), ...(entry.headers ?? {})}
    });
  };
}

test('resolvePlatformTarget maps supported macOS/Linux/Windows platforms and explains unsupported ones', () => {
  const macArm = resolvePlatformTarget({platform: 'darwin', arch: 'arm64', version: '1.0.0'});
  assert.equal(macArm.supported, true);
  assert.equal(macArm.os, 'macos');
  assert.equal(macArm.arch, 'aarch64');
  assert.equal(macArm.asset, 'vscode-db-server-macos-aarch64.gz');

  const linuxX64 = resolvePlatformTarget({platform: 'linux', arch: 'x64', version: '1.0.0'});
  assert.equal(linuxX64.supported, true);
  assert.equal(linuxX64.os, 'linux');
  assert.equal(linuxX64.arch, 'x86_64');
  assert.equal(linuxX64.asset, 'vscode-db-server-linux-x86_64.gz');

  const win = resolvePlatformTarget({platform: 'win32', arch: 'x64', version: '1.0.0'});
  assert.equal(win.supported, true);
  assert.equal(win.os, 'windows');
  assert.equal(win.arch, 'x86_64');
  assert.equal(win.binaryName, 'vscode-db-server.exe');
  assert.equal(win.asset, 'vscode-db-server-windows-x86_64.gz');

  const badArch = resolvePlatformTarget({platform: 'linux', arch: 's390x', version: '1.0.0'});
  assert.equal(badArch.supported, false);
  assert.match(badArch.reason, /s390x/);
});

test('buildDownloadUrls supports default GitHub, mirror prefix, {url} template, and rejects insecure http', () => {
  const target = resolvePlatformTarget({platform: 'darwin', arch: 'arm64', version: '1.0.0'});
  assert.equal(target.supported, true);

  const def = buildDownloadUrls({version: '1.0.0', target});
  assert.equal(def.assetUrl, 'https://github.com/cl1107/vscode-db/releases/download/v1.0.0/vscode-db-server-macos-aarch64.gz');
  assert.equal(def.checksumUrl, `${def.assetUrl}.sha256`);

  const prefix = buildDownloadUrls({version: '1.0.0', target, mirrorBaseUrl: 'https://mirror.example.com/vscode-db/'});
  assert.equal(prefix.assetUrl, 'https://mirror.example.com/vscode-db/vscode-db-server-macos-aarch64.gz');
  assert.equal(prefix.checksumUrl, 'https://mirror.example.com/vscode-db/vscode-db-server-macos-aarch64.gz.sha256');

  const tmpl = buildDownloadUrls({version: '1.0.0', target, mirrorBaseUrl: 'https://ghproxy.example.com/{url}'});
  assert.equal(tmpl.assetUrl, `https://ghproxy.example.com/${def.assetUrl}`);
  assert.equal(tmpl.checksumUrl, `https://ghproxy.example.com/${def.checksumUrl}`);

  assert.throws(
    () => buildDownloadUrls({version: '1.0.0', target, mirrorBaseUrl: 'http://example.com/mirror'}),
    err => err instanceof SidecarInstallError && err.code === 'invalid-mirror'
  );
});

test('parseSha256 extracts digest and rejects malformed content', () => {
  const hash = 'a'.repeat(64);
  assert.equal(parseSha256(`${hash.toUpperCase()}  vscode-db-server-macos-aarch64.gz\n`), hash);
  assert.throws(
    () => parseSha256('not-a-valid-sha256'),
    err => err instanceof SidecarInstallError && err.code === 'checksum'
  );
});

test('findExistingSidecar follows configured > bundled > storage > legacy precedence', async () => {
  await withTempDir(async dir => {
    const storageDir = join(dir, 'storage');
    const extensionPath = join(dir, 'ext');
    const homeDir = join(dir, 'home');
    const target = resolvePlatformTarget({platform: 'linux', arch: 'x64', version: '0.1.57'});
    assert.equal(target.supported, true);

    // 1. Missing when nothing exists
    const missing = await findExistingSidecar({
      version: '0.1.57', storageDir, extensionPath, homeDir, platform: 'linux', arch: 'x64'
    });
    assert.equal(missing.kind, 'missing');
    assert.equal(missing.targetPath, storageBinaryPath(storageDir, '0.1.57', target));

    // 2. Legacy fallback
    const legacy = legacyBinaryPath('0.1.57', target, homeDir);
    await createExecutable(legacy);
    const fromLegacy = await findExistingSidecar({
      version: '0.1.57', storageDir, extensionPath, homeDir, platform: 'linux', arch: 'x64'
    });
    assert.deepEqual(fromLegacy, {kind: 'found', path: legacy, source: 'legacy'});

    // 3. Storage overrides legacy
    const managed = storageBinaryPath(storageDir, '0.1.57', target);
    await createExecutable(managed);
    const fromStorage = await findExistingSidecar({
      version: '0.1.57', storageDir, extensionPath, homeDir, platform: 'linux', arch: 'x64'
    });
    assert.deepEqual(fromStorage, {kind: 'found', path: managed, source: 'storage'});

    // 4. Bundled overrides storage
    const bundled = bundledBinaryPath(extensionPath, '0.1.57', target);
    await createExecutable(bundled);
    const fromBundled = await findExistingSidecar({
      version: '0.1.57', storageDir, extensionPath, homeDir, platform: 'linux', arch: 'x64'
    });
    assert.deepEqual(fromBundled, {kind: 'found', path: bundled, source: 'bundled'});

    // 5. Configured overrides everything; invalid configured fails explicitly without fallback
    const custom = join(dir, 'custom-bin');
    await createExecutable(custom);
    const fromConfigured = await findExistingSidecar({
      version: '0.1.57', storageDir, extensionPath, homeDir, configuredPath: custom, platform: 'linux', arch: 'x64'
    });
    assert.deepEqual(fromConfigured, {kind: 'found', path: custom, source: 'configured'});

    const invalidRelative = await findExistingSidecar({
      version: '0.1.57', storageDir, extensionPath, homeDir, configuredPath: 'relative/bin', platform: 'linux', arch: 'x64'
    });
    assert.equal(invalidRelative.kind, 'configured-invalid');

    const invalidMissing = await findExistingSidecar({
      version: '0.1.57', storageDir, extensionPath, homeDir, configuredPath: join(dir, 'missing-bin'), platform: 'linux', arch: 'x64'
    });
    assert.equal(invalidMissing.kind, 'configured-invalid');
  });
});

test('downloadSidecar verifies SHA-256, extracts gzip, sets executable mode, and cleans temp dir', async () => {
  await withTempDir(async dir => {
    const payload = Buffer.from('#!/bin/sh\necho vscode-db-server-1.0.0\n', 'utf8');
    const archive = gzipSync(payload);
    const sha = createHash('sha256').update(archive).digest('hex');
    const target = resolvePlatformTarget({version: '0.1.57'});
    assert.equal(target.supported, true);

    const baseUrl = 'https://mirror.example.com/vscode-db';
    const fetchImpl = createMemoryFetch({
      [`${baseUrl}/${target.checksumAsset}`]: {body: `${sha}  ${target.asset}\n`},
      [`${baseUrl}/${target.asset}`]: {body: archive}
    });

    const storageDir = join(dir, 'storage');
    const targetPath = storageBinaryPath(storageDir, '0.1.57', target);
    const phases = [];

    const installed = await downloadSidecar({
      version: '0.1.57',
      targetPath,
      target,
      mirrorBaseUrl: baseUrl,
      fetchImpl,
      onProgress: p => phases.push(p.phase)
    });

    assert.equal(installed, targetPath);
    assert.deepEqual(await readFile(targetPath), payload);
    const info = await stat(targetPath);
    if (process.platform === 'win32') assert.equal(target.binaryName, 'vscode-db-server.exe');
    else assert.equal(info.mode & 0o111, 0o111);
    assert.ok(phases.includes('checksum'));
    assert.ok(phases.includes('downloading'));
    assert.ok(phases.includes('verifying'));
    assert.ok(phases.includes('extracting'));

    // Temp directory cleaned up
    const entries = await readdir(join(targetPath, '..'));
    assert.deepEqual(entries, [target.binaryName]);

    // Subsequent lookup finds the downloaded binary
    const resolved = await findExistingSidecar({
      version: '0.1.57',
      storageDir,
      homeDir: join(dir, 'empty-home')
    });
    assert.deepEqual(resolved, {kind: 'found', path: targetPath, source: 'storage'});
  });
});

test('downloadSidecar fails cleanly on checksum mismatch, HTTP 404, and cancellation', async () => {
  await withTempDir(async dir => {
    const archive = gzipSync(Buffer.from('binary-content', 'utf8'));
    const target = resolvePlatformTarget({platform: 'linux', arch: 'x64', version: '0.1.57'});
    assert.equal(target.supported, true);

    const baseUrl = 'https://mirror.example.com';
    const fetchImpl = createMemoryFetch({
      [`${baseUrl}/bad-sha/${target.checksumAsset}`]: {body: `${'0'.repeat(64)}  ${target.asset}\n`},
      [`${baseUrl}/bad-sha/${target.asset}`]: {body: archive}
    });

    const targetPath = join(dir, 'bin', 'vscode-db-server');

    await assert.rejects(
      () => downloadSidecar({version: '0.1.57', targetPath, target, mirrorBaseUrl: `${baseUrl}/bad-sha`, fetchImpl}),
      err => err instanceof SidecarInstallError && err.code === 'checksum'
    );
    assert.deepEqual(await readdir(join(dir, 'bin')), []);

    await assert.rejects(
      () => downloadSidecar({version: '0.1.57', targetPath, target, mirrorBaseUrl: `${baseUrl}/missing`, fetchImpl}),
      err => err instanceof SidecarInstallError && err.code === 'network'
    );
    assert.deepEqual(await readdir(join(dir, 'bin')), []);

    const controller = new AbortController();
    controller.abort();
    await assert.rejects(
      () => downloadSidecar({version: '0.1.57', targetPath, target, mirrorBaseUrl: `${baseUrl}/bad-sha`, fetchImpl, signal: controller.signal}),
      err => err instanceof SidecarInstallError && err.code === 'cancelled'
    );
  });
});

test('SidecarProvisioner deduplicates concurrent download calls', async () => {
  const provisioner = new SidecarProvisioner();
  let calls = 0;
  const work = () => provisioner.runSingleFlight(async () => {
    calls += 1;
    await new Promise(resolve => setTimeout(resolve, 30));
    return '/tmp/vscode-db-server';
  });

  const [a, b, c] = await Promise.all([work(), work(), work()]);
  assert.equal(calls, 1);
  assert.equal(a, '/tmp/vscode-db-server');
  assert.equal(b, '/tmp/vscode-db-server');
  assert.equal(c, '/tmp/vscode-db-server');
});

test('Sidecar accepts an async binary resolver callback', async () => {
  let resolvedCount = 0;
  const engine = new Sidecar({
    binary: async () => {
      resolvedCount += 1;
      return '/nonexistent/vscode-db-server';
    },
    storage: '/nonexistent'
  });
  await assert.rejects(() => engine.start(), /missing or not executable/);
  assert.equal(resolvedCount, 1);
});
