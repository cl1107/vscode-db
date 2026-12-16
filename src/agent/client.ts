import { z } from 'zod';
import { AgentError } from './protocol';
import { AGENT_SQL_DEFAULT_ROWS, AGENT_SQL_MAX_CHARS, AGENT_SQL_MAX_ROWS, isAgentSql } from './query-contract';

const name = z.string().min(1).max(256).regex(/\S/).regex(/^[^\x00-\x1f\x7f]+$/);
const connection = name.describe('Exact approved connection ID from db_connections');
const schema = name.describe('Exact schema name; specify when ambiguous').optional();
const limit = z.number().int().min(1).max(200).describe('Maximum entries, default 100').optional();
const empty = z.strictObject({});

// Keep the CLI and MCP allowlists identical. Workspace is fixed by the process,
// never read from a tool argument; the gateway enforces access independently.
export const commands = [
  { method: 'status', description: 'Check the VS Code DB agent gateway.', inputSchema: empty },
  { method: 'context', description: 'Get the approved workspace default and active SQL binding, without document text.', inputSchema: empty },
  { method: 'connections', description: 'List approved database connection IDs and drivers.', inputSchema: empty },
  { method: 'schemas', description: 'List schema names.', inputSchema: z.strictObject({ connection, limit }) },
  { method: 'tables', description: 'List tables and views in one schema.', inputSchema: z.strictObject({ connection, schema, limit }) },
  { method: 'search', description: 'Find table and view names by case-insensitive literal substring in one schema.',
    inputSchema: z.strictObject({ connection, schema, keyword: name, limit }) },
  { method: 'describe', description: 'Inspect metadata for an exact table or view name, without reading rows.',
    inputSchema: z.strictObject({ connection, schema, table: name }) },
  { method: 'query',
    description: 'Run one exact SQL statement in a separate Agent session after user review in VS Code. Read is the default and requires enforced read-only support. Use write only if the user requests a write. Do not retry an uncertain write.',
    inputSchema: z.strictObject({
      connection,
      sql: z.string().min(1).max(AGENT_SQL_MAX_CHARS).regex(/\S/)
        .refine(isAgentSql, 'SQL contains unsupported characters or is too long.')
        .describe('One SQL statement; use explicit schema qualification if needed'),
      mode: z.enum(['read', 'write']).optional().describe('Defaults to read. Write is explicit and still requires user approval.'),
      limit: z.number().int().min(1).max(AGENT_SQL_MAX_ROWS).optional()
        .describe(`Maximum returned rows, default ${AGENT_SQL_DEFAULT_ROWS}. Does not limit affected rows.`),
    }),
  },
] as const;

export function clientError(error: unknown) {
  // Never surface raw transport errors, paths, argv or stack traces to the agent.
  return { error: error instanceof AgentError
    ? { code: error.code, message: error.message }
    : { code: 'INTERNAL', message: 'VS Code DB request failed.' } };
}
