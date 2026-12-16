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
    ['query', '--connection', 'ro', '--sql', 'SELECT 1', '--sql-stdin'],
    ['query', '--connection', 'ro', '--sql', 'SELECT 1', '--schema', 'main'],
    ['query', '--connection', 'ro', '--sql', 'SELECT 1', '--limit', '101'],
    ['query', '--connection', 'ro', '--sql', 'SELECT 1\u202e'],
    ['query', '--connection', 'ro', '--sql', 'x'.repeat(4097)],
    ['query', '--connection', 'ro', '--sql', 'SELECT 1', '--yes'],
    ['status', '--write'],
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
test('CLI and SDK stdio expose the same strict commands with fixed workspace', async t => {
  const folder = await mkdtemp(join(tmpdir(), 'db agent CLI '));
  t.after(() => rm(folder, { recursive: true, force: true }));
  const entry = join(folder, 'cli.cjs');
  await build({
    entryPoints: ['src/agent/cli.ts'], platform: 'node', bundle: true, outfile: entry,
    plugins: [{ name: 'fixture', setup(builder) {
      builder.onLoad({ filter: /[\\/]agent[\\/]protocol\.ts$/ }, () => ({
        contents: `
          export class AgentError extends Error {
            constructor(code, message) { super(message); this.code = code; }
          }
          export async function callGateway(workspace, method, params) {
            if (method === 'context') throw Error('private diagnostic');
            if (method === 'query' && params.mode === 'write') {
              throw new AgentError('OUTCOME_UNKNOWN', 'Verify the write outcome before retrying.');
            }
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

  const read = await exec(process.execPath, [entry, 'query', '--connection', 'ro', '--sql', 'SELECT 1', '--limit', '8']);
  assert.deepEqual(JSON.parse(read.stdout).params, { connection: 'ro', sql: 'SELECT 1', limit: 8 });
  const piped = exec(process.execPath, [entry, 'query', '--connection', 'ro', '--sql-stdin']);
  piped.child.stdin.end('SELECT 川🚀\n');
  assert.equal(JSON.parse((await piped).stdout).params.sql, 'SELECT 川🚀\n');
  const oversized = exec(process.execPath, [entry, 'query', '--connection', 'ro', '--sql-stdin']);
  oversized.child.stdin.end(Buffer.alloc(16 * 1024 + 1, 'x'));
  await assert.rejects(oversized, error => error.code === 2 && JSON.parse(error.stderr).error.code === 'USAGE');
  await assert.rejects(exec(process.execPath, [entry, 'query', '--connection', 'rw', '--sql', 'UPDATE fixture SET x=1', '--write']),
    error => error.code === 1 && JSON.parse(error.stderr).error.code === 'OUTCOME_UNKNOWN');

  const transport = new StdioClientTransport({ command: process.execPath, args: [entry, 'mcp', '--workspace', folder] });
  const client = new Client({ name: 'test', version: '1' });
  t.after(() => client.close());
  await client.connect(transport);
  const { tools } = await client.listTools();
  assert.deepEqual(tools.map(tool => tool.name).sort(),
    ['db_connections', 'db_context', 'db_describe', 'db_query', 'db_schemas', 'db_search', 'db_status', 'db_tables']);
  const sqlTool = tools.find(tool => tool.name === 'db_query');
  assert.deepEqual(sqlTool.annotations, { readOnlyHint: false, destructiveHint: true, idempotentHint: false });
  assert.ok(tools.filter(tool => tool !== sqlTool).every(tool => tool.annotations.readOnlyHint));
  const q = { connection: 'ro', sql: 'SELECT 1', limit: 8 };
  const selected = await client.callTool({ name: 'db_query', arguments: q });
  assert.deepEqual(JSON.parse(selected.content[0].text).params, q);
  const write = await client.callTool({ name: 'db_query', arguments: { ...q, connection: 'rw', mode: 'write' } });
  assert.equal(write.isError, true);
  assert.equal(JSON.parse(write.content[0].text).error.code, 'OUTCOME_UNKNOWN');
  const bad = await client.callTool({ name: 'db_query', arguments: { ...q, confirm: true } });
  assert.equal(bad.isError, true);
  const response = await client.callTool({ name: 'db_search', arguments: result.params });
  assert.deepEqual(JSON.parse(response.content[0].text), result);
  assert.equal((await client.callTool({ name: 'db_status', arguments: { workspace: folder } })).isError, true);
  const failure = await client.callTool({ name: 'db_context', arguments: {} });
  assert.equal(failure.isError, true);
  assert.doesNotMatch(failure.content[0].text, /private diagnostic/);
  assert.equal(JSON.parse(failure.content[0].text).error.code, 'INTERNAL');
});
