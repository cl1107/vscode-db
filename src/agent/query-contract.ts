export const AGENT_SQL_DEFAULT_ROWS = 50;
export const AGENT_SQL_MAX_ROWS = 100;
export const AGENT_SQL_MAX_CHARS = 4096;
export const AGENT_SQL_MAX_BYTES = 16 * 1024;

// Only tab and LF are allowed as formatting control characters. Reject bidi
// controls and lone surrogates to keep the reviewed and executed text aligned.
export const AGENT_SQL_UNSAFE = /[\x00-\x08\x0b-\x1f\x7f-\x9f\u061c\u200e\u200f\u2028\u2029\u202a-\u202e\u2066-\u2069\ud800-\udfff\ufeff]/u;

export function isAgentSql(value: unknown): value is string {
  return typeof value === 'string' && value.length <= AGENT_SQL_MAX_CHARS && !!value.trim()
    && Buffer.byteLength(value) <= AGENT_SQL_MAX_BYTES && !AGENT_SQL_UNSAFE.test(value);
}
