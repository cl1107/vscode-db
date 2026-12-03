import {build} from 'esbuild';
await Promise.all([
  build({entryPoints: {extension:'src/extension.ts', sidecar:'src/sidecar.ts'}, outdir:'dist', bundle:true, platform:'node', target:'node20', external:['vscode']}),
  build({entryPoints: {'results':'src/webview/results.tsx'}, outdir:'dist', bundle:true, platform:'browser', target:'es2022', jsx:'automatic', minify:true}),
]);
