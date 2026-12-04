import type {Driver} from './sidecar';
import {quoteLiteral} from './dialect';

export type SqlToken={kind:'word'|'string'|'quoted'|'comment'|'symbol'|'space'|'number';text:string;start:number;end:number};

/**
 * Lightweight SQL tokenizer that respects single/double/backtick/bracket quotes,
 * line comments (--), and block comments (/* ... *\/).
 */
export function tokenizeSql(input:string):SqlToken[] {
  const tokens:SqlToken[]=[];
  let i=0;
  const n=input.length;
  while(i<n){
    const ch=input[i];
    if(/\s/.test(ch)){
      const start=i;
      while(i<n&&/\s/.test(input[i]))i++;
      tokens.push({kind:'space',text:input.slice(start,i),start,end:i});
      continue;
    }
    if(ch==='-'&&input[i+1]==='-'){
      const start=i;
      while(i<n&&input[i]!=='\n')i++;
      tokens.push({kind:'comment',text:input.slice(start,i),start,end:i});
      continue;
    }
    if(ch==='/'&&input[i+1]==='*'){
      const start=i;
      i+=2;
      while(i<n&&!(input[i]==='*'&&input[i+1]==='/'))i++;
      if(i<n)i+=2;
      tokens.push({kind:'comment',text:input.slice(start,i),start,end:i});
      continue;
    }
    if(ch==="'"){
      const start=i++;
      while(i<n){
        if(input[i]==="'"&&input[i+1]==="'"){i+=2;continue;}
        if(input[i]==="'"){i++;break;}
        i++;
      }
      tokens.push({kind:'string',text:input.slice(start,i),start,end:i});
      continue;
    }
    if(ch==='"'||ch==='`'||ch==='['){
      const close=ch==='['?']':ch;
      const start=i++;
      while(i<n){
        if(input[i]===close&&input[i+1]===close){i+=2;continue;}
        if(input[i]===close){i++;break;}
        i++;
      }
      tokens.push({kind:'quoted',text:input.slice(start,i),start,end:i});
      continue;
    }
    if(/[0-9]/.test(ch)){
      const start=i;
      while(i<n&&/[0-9._]/.test(input[i]))i++;
      tokens.push({kind:'number',text:input.slice(start,i),start,end:i});
      continue;
    }
    if(/[a-zA-Z_$]/.test(ch)){
      const start=i;
      while(i<n&&/[a-zA-Z0-9_$#]/.test(input[i]))i++;
      tokens.push({kind:'word',text:input.slice(start,i),start,end:i});
      continue;
    }
    const two=input.slice(i,i+2);
    if(two==='::'||two==='<>'||two==='!='||two==='<='||two==='>='||two==='||'){
      tokens.push({kind:'symbol',text:two,start:i,end:i+2});
      i+=2;
      continue;
    }
    tokens.push({kind:'symbol',text:ch,start:i,end:i+1});
    i++;
  }
  return tokens;
}

export type UnsafeWarning={kind:'deleteNoWhere'|'updateNoWhere'|'truncate'|'drop';summary:string;sql:string};

/**
 * Detects potentially destructive SQL statements before execution:
 * - DELETE without WHERE
 * - UPDATE without WHERE
 * - TRUNCATE
 * - DROP TABLE / VIEW / SCHEMA / DATABASE / INDEX
 */
export function detectUnsafeStatements(statements:string[]):UnsafeWarning[] {
  const warnings:UnsafeWarning[]=[];
  for(const sql of statements){
    const sig=tokenizeSql(sql).filter(t=>t.kind!=='space'&&t.kind!=='comment');
    if(!sig.length)continue;
    // Skip leading WITH ... CTEs to find the main DML verb at depth 0
    let idx=0;
    if(sig[0].kind==='word'&&sig[0].text.toUpperCase()==='WITH'){
      let depth=0;
      idx=1;
      while(idx<sig.length){
        const t=sig[idx];
        if(t.kind==='symbol'&&t.text==='(')depth++;
        else if(t.kind==='symbol'&&t.text===')')depth=Math.max(0,depth-1);
        else if(depth===0&&t.kind==='word'){
          const u=t.text.toUpperCase();
          if(u==='SELECT'||u==='INSERT'||u==='UPDATE'||u==='DELETE'||u==='MERGE')break;
        }
        idx++;
      }
    }
    const head=sig[idx];
    if(!head||head.kind!=='word')continue;
    const verb=head.text.toUpperCase();
    if(verb==='TRUNCATE'){
      warnings.push({kind:'truncate',summary:'TRUNCATE removes all rows from the table.',sql});
      continue;
    }
    if(verb==='DROP'){
      const target=sig[idx+1]?.kind==='word'?sig[idx+1].text.toUpperCase():'OBJECT';
      warnings.push({kind:'drop',summary:`DROP ${target} permanently deletes the database object.`,sql});
      continue;
    }
    if(verb==='DELETE'||verb==='UPDATE'){
      let depth=0,hasWhere=false;
      for(let k=idx+1;k<sig.length;k++){
        const t=sig[k];
        if(t.kind==='symbol'&&t.text==='(')depth++;
        else if(t.kind==='symbol'&&t.text===')')depth=Math.max(0,depth-1);
        else if(depth===0&&t.kind==='word'&&t.text.toUpperCase()==='WHERE'){hasWhere=true;break;}
      }
      if(!hasWhere){
        warnings.push({
          kind:verb==='DELETE'?'deleteNoWhere':'updateNoWhere',
          summary:`${verb} without a WHERE clause affects every row in the table.`,
          sql
        });
      }
    }
  }
  return warnings;
}

export type ParamMatch={name:string;start:number;end:number};

/**
 * Finds named query parameters (`:name` or `${name}`) outside strings, quoted identifiers,
 * comments, and PostgreSQL type casts (`::type`).
 */
export function findSqlParameters(sql:string):ParamMatch[] {
  const tokens=tokenizeSql(sql);
  const matches:ParamMatch[]=[];
  for(let i=0;i<tokens.length;i++){
    const t=tokens[i];
    // :paramName (not preceded by : or ::, and not followed by =)
    if(t.kind==='symbol'&&t.text===':'){
      const next=tokens[i+1];
      if(next&&next.kind==='word'&&next.start===t.end&&tokens[i+2]?.text!=='='){
        matches.push({name:next.text,start:t.start,end:next.end});
        i++;
      }
      continue;
    }
    // ${paramName}
    if(t.kind==='word'&&t.text==='$'){
      const open=tokens[i+1],name=tokens[i+2],close=tokens[i+3];
      if(open?.text==='{'&&name?.kind==='word'&&close?.text==='}'&&
        open.start===t.end&&name.start===open.end&&close.start===name.end){
        matches.push({name:name.text,start:t.start,end:close.end});
        i+=3;
      }
    }
  }
  return matches;
}

/** Unique parameter names in order of first appearance. */
export function uniqueSqlParameters(sql:string):string[] {
  const seen=new Set<string>();
  const names:string[]=[];
  for(const m of findSqlParameters(sql)){
    if(!seen.has(m.name)){seen.add(m.name);names.push(m.name);}
  }
  return names;
}

/**
 * Substitutes parameter placeholders with SQL literals.
 * Passing `null` or literal `NULL` (when rawNull=true) produces SQL `NULL`;
 * numbers can be entered as raw numeric literals if valid, otherwise quoted strings.
 */
export function substituteSqlParameters(sql:string,values:Record<string,string>,driver:Driver):string {
  const matches=findSqlParameters(sql);
  if(!matches.length)return sql;
  let out='',cursor=0;
  for(const m of matches){
    out+=sql.slice(cursor,m.start);
    const raw=values[m.name]??'';
    if(/^null$/i.test(raw.trim()))out+='NULL';
    else if(/^-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?$/.test(raw.trim()))out+=raw.trim();
    else out+=quoteLiteral(raw,driver);
    cursor=m.end;
  }
  return out+sql.slice(cursor);
}

const KEYWORDS=new Set([
  'SELECT','FROM','WHERE','AND','OR','NOT','IN','IS','NULL','AS','ON','JOIN','INNER','LEFT','RIGHT','FULL','OUTER','CROSS',
  'GROUP','BY','ORDER','HAVING','LIMIT','OFFSET','FETCH','FIRST','NEXT','ROWS','ONLY','TOP','UNION','ALL','DISTINCT',
  'INSERT','INTO','VALUES','UPDATE','SET','DELETE','CREATE','ALTER','DROP','TRUNCATE','TABLE','VIEW','INDEX','UNIQUE',
  'PRIMARY','KEY','FOREIGN','REFERENCES','CONSTRAINT','DEFAULT','CHECK','CASCADE','RESTRICT','CASE','WHEN','THEN','ELSE','END',
  'WITH','RECURSIVE','EXISTS','BETWEEN','LIKE','ILIKE','ASC','DESC','NULLS','LAST','OVER','PARTITION','RETURNING','EXPLAIN'
]);

const MAJOR_CLAUSES=new Set([
  'SELECT','FROM','WHERE','HAVING','LIMIT','OFFSET','VALUES','SET','UNION','RETURNING','FETCH'
]);
const TWO_WORD_CLAUSES=new Set([
  'GROUP BY','ORDER BY','LEFT JOIN','RIGHT JOIN','INNER JOIN','FULL JOIN','CROSS JOIN','OUTER JOIN','UNION ALL','INSERT INTO','DELETE FROM'
]);
const INDENT_CLAUSES=new Set(['AND','OR']);

/**
 * Clean, deterministic SQL formatter for VS Code DocumentFormattingEditProvider.
 * Preserves comments, strings, quoted identifiers, and statement separators (;).
 */
export function formatSql(input:string,indentUnit='  '):string {
  const tokens=tokenizeSql(input);
  const parts:string[]=[];
  let depth=0;
  let lineStart=true;
  let prev:SqlToken|undefined;

  const newline=(extraIndent=0)=>{
    while(parts.length&&parts[parts.length-1]===' ')parts.pop();
    parts.push('\n'+indentUnit.repeat(Math.max(0,depth+extraIndent)));
    lineStart=true;
  };
  const space=()=>{
    if(!lineStart&&parts.length&&parts[parts.length-1]!==' '&&parts[parts.length-1]!=='('&&parts[parts.length-1]!=='.'&&parts[parts.length-1]!=='::')
      parts.push(' ');
  };

  // Strip spaces while keeping comments
  const stream=tokens.filter(t=>t.kind!=='space');
  for(let i=0;i<stream.length;i++){
    const t=stream[i];
    if(t.kind==='comment'){
      if(!lineStart)parts.push(' ');
      parts.push(t.text);
      newline();
      prev=t;
      continue;
    }
    if(t.kind==='symbol'){
      if(t.text===';'){
        while(parts.length&&parts[parts.length-1]===' ')parts.pop();
        parts.push(';');
        if(i<stream.length-1){parts.push('\n\n');lineStart=true;}
        depth=0;
        prev=t;
        continue;
      }
      if(t.text===','){
        while(parts.length&&parts[parts.length-1]===' ')parts.pop();
        parts.push(',');
        if(depth===0)newline(1);
        else parts.push(' ');
        prev=t;
        continue;
      }
      if(t.text==='('){
        if(prev&&prev.kind==='word'&&KEYWORDS.has(prev.text.toUpperCase()))space();
        parts.push('(');
        depth++;
        lineStart=false;
        prev=t;
        continue;
      }
      if(t.text===')'){
        while(parts.length&&parts[parts.length-1]===' ')parts.pop();
        depth=Math.max(0,depth-1);
        parts.push(')');
        lineStart=false;
        prev=t;
        continue;
      }
      if(t.text==='.'||t.text==='::'){
        while(parts.length&&parts[parts.length-1]===' ')parts.pop();
        parts.push(t.text);
        lineStart=false;
        prev=t;
        continue;
      }
      space();
      parts.push(t.text);
      lineStart=false;
      prev=t;
      continue;
    }

    if(t.kind==='word'){
      const upper=t.text.toUpperCase();
      const next=stream[i+1];
      const pair=next?.kind==='word'?`${upper} ${next.text.toUpperCase()}`:'';
      if(TWO_WORD_CLAUSES.has(pair)){
        if(!lineStart)newline();
        parts.push(pair);
        lineStart=false;
        i++;
        prev=next;
        continue;
      }
      if(MAJOR_CLAUSES.has(upper)||upper==='JOIN'){
        if(!lineStart)newline();
        parts.push(upper);
        lineStart=false;
        prev=t;
        continue;
      }
      if(INDENT_CLAUSES.has(upper)&&depth===0){
        if(!lineStart)newline(1);
        parts.push(upper);
        lineStart=false;
        prev=t;
        continue;
      }
      space();
      parts.push(KEYWORDS.has(upper)?upper:t.text);
      lineStart=false;
      prev=t;
      continue;
    }

    space();
    parts.push(t.text);
    lineStart=false;
    prev=t;
  }

  return parts.join('').replace(/[ \t]+\n/g,'\n').trimEnd()+(input.endsWith('\n')?'\n':'');
}
