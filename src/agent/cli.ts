import { parseArgs } from 'node:util';
import { commands, clientError } from './client';
import { AgentError, callGateway } from './protocol';

const help = `Usage: vscode-db <command> [--workspace <folder>] [--json]

  status | context | connections
  schemas  --connection <id> [--limit <n>]
  tables   --connection <id> [--schema <name>] [--limit <n>]
  search   --connection <id> [--schema <name>] --keyword <text> [--limit <n>]
  describe --connection <id> [--schema <name>] --table <name>
  mcp      Start the MCP stdio adapter for this workspace.

Use the exact trusted VS Code folder (default: current directory).
Metadata only. JSON output is the default. Limit: 1-200, default 100.
`;

function usage(): never {
  throw new AgentError('USAGE', 'Invalid arguments. Run vscode-db --help for metadata commands.');
}

function parse(argv: string[]) {
  const string = { type: 'string' } as const;
  try {
    const { tokens, values, positionals } = parseArgs({
      args: argv, tokens: true, allowPositionals: true, strict: true,
      options: {
        workspace: string, connection: string, schema: string, table: string, keyword: string, limit: string,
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

async function main(argv: string[]) {
  const { values, positionals } = parse(argv);
  const { workspace = process.cwd(), help: showHelp, json, ...params } = values;
  if (showHelp || !argv.length) {
    process.stdout.write(help);
    return;
  }
  if (!workspace || positionals.length !== 1) usage();
  const [method] = positionals;
  if (method === 'mcp') {
    if (json || Object.keys(params).length) usage();
    const { serve } = await import('./mcp.js');
    return serve(workspace);
  }

  const command = commands.find(c => c.method === method);
  if (!command) usage();
  if (params.limit !== undefined && !/^\d+$/.test(params.limit)) usage();
  const input = command.inputSchema.safeParse(
    params.limit === undefined ? params : { ...params, limit: Number(params.limit) },
  );
  if (!input.success) usage();
  const result = await callGateway(workspace, command.method, input.data);
  process.stdout.write(JSON.stringify(result) + '\n');
}

main(process.argv.slice(2)).catch(error => {
  const failure = clientError(error);
  process.stderr.write(JSON.stringify(failure) + '\n');
  process.exitCode = failure.error.code === 'USAGE' ? 2 : 1;
});
