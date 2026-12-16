const assert = require('node:assert/strict');
const { test } = require('node:test');
const { mkdtemp, rm } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { join, resolve } = require('node:path');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { build } = require('esbuild');
const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
const { StdioClientTransport } = require('@modelcontextprotocol/sdk/client/stdio.js');

const exec = promisify(execFile);
const cli = resolve('dist/vscode-db.js');

test('packaged CLI rejects malformed arguments and unavailable folders without echoing input', async () => {
  for (const args of [
    ['status', '--workspace', '.', '--workspace', '.'],
    ['tables', '--connection', 'ro', '--limit', '201'],
    ['describe', '--connection', 'ro'],
    ['query', '--sql', 'private diagnostic'],
  ]) {
    await assert.rejects(exec(process.execPath, [cli, ...args]), err => {
      assert.equal(err.code, 2);
      assert.equal(err.stdout, '');
      assert.doesNotMatch(err.stderr, /private diagnostic/);
      assert.equal(JSON.parse(err.stderr).error.code, 'USAGE');
      return true;
    });
  }
  await assert.rejects(exec(process.execPath, [cli, 'status', '--workspace', cli]), err =>
    err.code === 1 && JSON.parse(err.stderr).error.code === 'WORKSPACE');
});

// Keep exercising both subprocesses on hosts that forbid binding Unix sockets.
// Stub only the IPC boundary, never add test hooks to the installed CLI.
test('CLI and SDK stdio expose the same strict metadata commands with fixed workspace', async t => {
  const folder = await mkdtemp(join(tmpdir(), 'db agent CLI '));
  t.after(() => rm(folder, { recursive: true, force: true }));
  const entry = join(folder, 'cli.cjs');
  await build({
    entryPoints: ['src/agent/cli.ts'], platform: 'node', bundle: true, outfile: entry,
    plugins: [{ name: 'fixture', setup(builder) {
      builder.onLoad({ filter: /[\\/]agent[\\/]protocol\.ts$/ }, () => ({
        contents: `
          export class AgentError extends Error {}
          export async function callGateway(workspace, method, params) {
            if (method === 'context') throw Error('private diagnostic');
            return { workspace, method, params };
          }
        `,
      }));
    } }],
  });
  const { stdout, stderr } = await exec(process.execPath, [entry, '--workspace', folder, 'search',
    '--connection', 'ro', '--schema', '中文', '--keyword', '订单', '--limit', '8', '--json']);
  assert.equal(stderr, '');
  const result = JSON.parse(stdout);
  assert.deepEqual(result, { workspace: folder, method: 'search', params: { connection: 'ro', schema: '中文', keyword: '订单', limit: 8 } });

  const transport = new StdioClientTransport({ command: process.execPath, args: [entry, 'mcp', '--workspace', folder] });
  const client = new Client({ name: 'test', version: '1' });
  t.after(() => client.close());
  await client.connect(transport);
  const { tools } = await client.listTools();
  assert.deepEqual(tools.map(tool => tool.name).sort(),
    ['db_connections', 'db_context', 'db_describe', 'db_schemas', 'db_search', 'db_status', 'db_tables']);
  assert.ok(tools.every(tool => tool.annotations.readOnlyHint));
  const response = await client.callTool({ name: 'db_search', arguments: result.params });
  assert.deepEqual(JSON.parse(response.content[0].text), result);
  assert.equal((await client.callTool({ name: 'db_status', arguments: { workspace: folder } })).isError, true);
  const failure = await client.callTool({ name: 'db_context', arguments: {} });
  assert.equal(failure.isError, true);
  assert.doesNotMatch(failure.content[0].text, /private diagnostic/);
  assert.equal(JSON.parse(failure.content[0].text).error.code, 'INTERNAL');
});
