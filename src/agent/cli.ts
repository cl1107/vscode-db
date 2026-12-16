import { addAbortSignal } from 'node:stream';
import { parseArgs } from 'node:util';
import { commands, clientError } from './client';
import { AgentError, callGateway } from './protocol';
import { AGENT_SQL_DEFAULT_ROWS, AGENT_SQL_MAX_BYTES, AGENT_SQL_MAX_ROWS } from './query-contract';

const help = `Usage: vscode-db <command> [--workspace <folder>] [--json]

  status | context | connections
  schemas  --connection <id> [--limit <n>]
  tables   --connection <id> [--schema <name>] [--limit <n>]
  search   --connection <id> [--schema <name>] --keyword <text> [--limit <n>]
  describe --connection <id> [--schema <name>] --table <name>
  query    --connection <id> (--sql <statement> | --sql-stdin) [--limit <n>] [--write]
  mcp      Start the MCP stdio adapter for this workspace.

Use the exact trusted VS Code folder (default: current directory).
JSON output is the default. Catalog limit: 1-200, default 100.
Query defaults to read and requires VS Code approval. --write does not bypass it.
Query row limit: 1-${AGENT_SQL_MAX_ROWS}, default ${AGENT_SQL_DEFAULT_ROWS}; does not cap affected rows.
Use --sql-stdin with piped UTF-8 SQL to avoid putting it in process arguments.
If a write outcome is unknown, check the database state before retrying.
`;

function usage(): never {
  throw new AgentError('USAGE', 'Invalid arguments. Run vscode-db --help.');
}

function parse(argv: string[]) {
  const string = { type: 'string' } as const;
  try {
    const { tokens, values, positionals } = parseArgs({
      args: argv, tokens: true, allowPositionals: true, strict: true,
      options: {
        workspace: string, connection: string, schema: string, table: string, keyword: string, limit: string,
        sql: string, 'sql-stdin': { type: 'boolean' }, write: { type: 'boolean' },
        json: { type: 'boolean' }, help: { type: 'boolean', short: 'h' },
      },
    });
    const keys = tokens.flatMap(t => t.kind === 'option' ? [t.name] : []);
    if (new Set(keys).size !== keys.length) usage();
    return { values, positionals };
  } catch {
    // parseArgs messages may include user-supplied values.
    usage();
  }
}

async function readSql() {
  if (process.stdin.isTTY) usage();
  const chunks: Buffer[] = [];
  let bytes = 0;
  try {
    const stream = addAbortSignal(AbortSignal.timeout(30_000), process.stdin);
    for await (const chunk of stream) {
      bytes += chunk.length;
      if (bytes > AGENT_SQL_MAX_BYTES) usage();
      chunks.push(chunk);
    }
    // Retain the exact statement, including any LF, for user review.
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(Buffer.concat(chunks));
  } catch {
    usage();
  }
}

async function main(argv: string[]) {
  const { values, positionals } = parse(argv);
  const { workspace = process.cwd(), help: showHelp, json, sql, 'sql-stdin': stdin, write, ...params } = values;
  if (showHelp || !argv.length) {
    process.stdout.write(help);
    return;
  }
  if (!workspace || positionals.length !== 1) usage();
  const [method] = positionals;
  if (method !== 'query' && (sql !== undefined || stdin || write)) usage();
  if (method === 'mcp') {
    if (json || Object.keys(params).length) usage();
    const { serve } = await import('./mcp.js');
    return serve(workspace);
  }

  const command = commands.find(c => c.method === method);
  if (!command) usage();
  if (params.limit !== undefined && !/^\d+$/.test(params.limit)) usage();
  const args: Record<string, unknown> = { ...params };
  if (params.limit !== undefined) args.limit = Number(params.limit);
  if (method === 'query') {
    if (Boolean(stdin) === (sql !== undefined) || !params.connection
        || params.schema !== undefined || params.table !== undefined || params.keyword !== undefined) usage();
    args.sql = sql ?? await readSql();
    if (write) args.mode = 'write';
  }
  const input = command.inputSchema.safeParse(args);
  if (!input.success) usage();
  const result = await callGateway(workspace, command.method, input.data);
  process.stdout.write(JSON.stringify(result) + '\n');
}

main(process.argv.slice(2)).catch(error => {
  const failure = clientError(error);
  process.stderr.write(JSON.stringify(failure) + '\n');
  process.exitCode = failure.error.code === 'USAGE' ? 2 : 1;
});
