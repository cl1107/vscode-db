import {execFileSync} from 'node:child_process';
import {chmodSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync} from 'node:fs';
import {homedir} from 'node:os';
import {join, resolve} from 'node:path';

const root = resolve(import.meta.dirname, '..');
const localSdk = join(homedir(), '.dotnet', process.platform === 'win32' ? 'dotnet.exe' : 'dotnet');
const dotnet = process.env.DOTNET_BIN || (existsSync(localSdk) ? localSdk : 'dotnet');
const {platforms, architectures, version: serverVersion} =
  JSON.parse(readFileSync(join(root, 'src/server-platforms.json'), 'utf8'));
const host = Object.keys(platforms).find(os => platforms[os].node === process.platform);
const nativeRid = `${host}-${process.arch}`;
const [, , command, rid = nativeRid] = process.argv;

function run(file, ...args) {
  execFileSync(file, args, {cwd: root, stdio: 'inherit', windowsHide: true});
}

function publish() {
  const [os, arch] = rid.split('-');
  if (!Object.hasOwn(platforms, os) || !Object.hasOwn(architectures, arch) || rid !== `${os}-${arch}`) {
    throw new Error(`Unsupported RID: ${rid}`);
  }
  const platform = platforms[os];
  const folder = `bin/v${serverVersion}/${platform.folder}-${architectures[arch]}`;
  const binary = `${folder}/vscode-db-server${platform.extension}`;
  const path = join(root, binary);
  // The VSIX already compresses the executable. Avoid inflating assemblies on first use.
  const precompile = rid === 'osx-arm64' && rid === nativeRid;
  run(dotnet, 'publish', 'server/src/VsCodeDb.Server/VsCodeDb.Server.csproj',
    '-c', 'Release', '-r', rid, '--self-contained', 'true', '-p:PublishSingleFile=true',
    '-p:IncludeNativeLibrariesForSelfExtract=true', `-p:EnableCompressionInSingleFile=${!precompile}`,
    `-p:PublishReadyToRun=${precompile}`,
    '-p:DebugType=none', '-o', folder);
  if (!statSync(path).isFile()) throw new Error(`Missing server: ${path}`);
  if (!platform.extension) chmodSync(path, 0o755);
  if (rid === nativeRid) {
    const banner = execFileSync(path, ['--version'], {encoding: 'utf8', windowsHide: true});
    if (!banner.startsWith(`vscode-db-server ${serverVersion} (`)) throw new Error('Server version does not match platform manifest');
  }
  console.log(path);
  return {binary, target: `${platform.node}-${arch}`};
}

function packageVsix({binary, target}) {
  run(process.execPath, 'build.mjs');
  const {version} = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
  const artifacts = join(root, 'artifacts');
  mkdirSync(artifacts, {recursive: true});
  // Include exactly one server without removing other local builds.
  const ignoreFile = join(artifacts, `${target}.vscodeignore`);
  const patterns = readFileSync(join(root, '.vscodeignore'), 'utf8');
  writeFileSync(ignoreFile, `${patterns}\nbin/**\n!${binary}\n`);
  const output = join(artifacts, `vscode-db-${version}-${target}.vsix`);
  run(process.execPath, 'node_modules/@vscode/vsce/vsce', 'package', '--target', target,
    '--no-dependencies', '--allow-missing-repository', '--skip-license', '--ignoreFile', ignoreFile, '-o', output);
}

switch (command) {
  case 'test':
    run(dotnet, 'test', 'server/tests/VsCodeDb.Server.Tests/VsCodeDb.Server.Tests.csproj', '-c', 'Release');
    break;
  case 'build': publish(); break;
  case 'package': packageVsix(publish()); break;
  default: throw new Error(`Unknown server command: ${command}`);
}
