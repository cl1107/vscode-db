import {build} from 'esbuild';
import {readdirSync} from 'node:fs';

// Every lowercase src/webview/<name>.tsx is a webview bundle (dist/<name>.js + dist/<name>.css).
const webviews=Object.fromEntries(readdirSync('src/webview').filter(f=>/^[a-z].*\.tsx$/.test(f)).map(f=>[f.slice(0,-4),`src/webview/${f}`]));
await Promise.all([
  build({entryPoints: {extension:'src/extension.ts', sidecar:'src/sidecar.ts', 'sidecar-installer':'src/sidecar-installer.ts', 'result-model':'src/result-model.ts'}, outdir:'dist', bundle:true, platform:'node', target:'node20', external:['vscode']}),
  build({entryPoints: {'vscode-db':'src/agent/cli.ts'}, outdir:'dist', bundle:true, platform:'node',
    target:'node20', banner:{js:'#!/usr/bin/env node\n/* vscode-db managed CLI */'}}),
  build({entryPoints: webviews, outdir:'dist', bundle:true, platform:'browser', target:'es2022', jsx:'automatic', minify:true}),
]);
