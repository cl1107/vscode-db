import type {Driver} from './sidecar';

/** SQL text helpers shared by every feature that writes SQL for a driver. */
export function quoteIdent(value:string,driver:Driver):string {
  if(driver==='sqlServer')return '['+value.split(']').join(']]')+']';
  const quote=driver==='mysql'||driver==='clickhouse'?'\x60':'"';
  return quote+value.split(quote).join(quote+quote)+quote;
}

/** `schema.table`, omitting an empty schema (SQLite main, default schema). */
export function qualifiedName(driver:Driver,schema:string|undefined,table:string):string {
  return (schema?quoteIdent(schema,driver)+'.':'')+quoteIdent(table,driver);
}

export function quoteLiteral(value:string,driver:Driver):string {
  if(value.includes('\0'))throw new Error('NUL bytes cannot be represented in a SQL literal.');
  // SQL modes disagree about backslash, so use a character expression in MySQL.
  if(driver==='mysql'&&value.includes('\\')){
    const hex=Array.from(new TextEncoder().encode(value),b=>b.toString(16).padStart(2,'0')).join('');
    return "CONVERT(X'"+hex+"' USING utf8mb4)";
  }
  if(driver==='clickhouse')return "'"+value.replace(/\\/g,'\\\\').replace(/'/g,"\\'")+"'";
  if(driver==='sqlServer')return "N'"+value.replace(/'/g,"''")+"'";
  const escape=driver==='postgres'&&value.includes('\\');
  return (escape?'E':'')+"'"+(escape?value.replace(/\\/g,'\\\\'):value).replace(/'/g,"''")+"'";
}

export function literalOrNull(value:string|null,driver:Driver):string {
  return value===null?'NULL':quoteLiteral(value,driver);
}

/** A boolean expression: does `haystack` (an SQL expression) contain `needle` (a literal) at `position` 1 or anywhere. */
export function positionOf(haystack:string,needle:string,driver:Driver):string {
  if(driver==='postgres')return 'STRPOS(CAST('+haystack+' AS TEXT), '+needle+')';
  if(driver==='sqlServer')return 'CHARINDEX('+needle+', CAST('+haystack+' AS NVARCHAR(MAX)))';
  if(driver==='clickhouse')return 'position(toString('+haystack+'), '+needle+')';
  return 'INSTR('+haystack+', '+needle+')';
}

/** `SELECT … LIMIT n` in each dialect. */
export function selectLimited(driver:Driver,target:string,columns:string,limit:number):string {
  const n=Math.max(1,Math.floor(limit));
  if(driver==='oracle')return `SELECT ${columns} FROM ${target} FETCH FIRST ${n} ROWS ONLY`;
  if(driver==='sqlServer')return `SELECT TOP ${n} ${columns} FROM ${target}`;
  return `SELECT ${columns} FROM ${target} LIMIT ${n}`;
}
