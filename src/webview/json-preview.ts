type JsonToken={text:string;kind?:'key'|'string'|'number'|'literal'};

export function looksLikeJson(value:string|null):boolean {
  return value!==null&&/^\s*[\[{]/.test(value);
}

export function formatJsonPreview(value:string):JsonToken[][]|undefined {
  if(!looksLikeJson(value))return;
  try{JSON.parse(value);}catch{return;}

  // Validate with JSON.parse and format the source tokens to preserve number precision and duplicate keys.
  const tokens=value.match(/"(?:[^"\\]|\\[\s\S])*"|[{}\[\],:]|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?|true|false|null/g)??[];
  const lines:JsonToken[][]=[[]];
  let depth=0;
  let line=lines[0];
  let lineBreak=false;
  for(let index=0;index<tokens.length;index++){
    const text=tokens[index];
    const next=tokens[index+1];
    const closing=text==='}'||text===']';
    if(closing)depth--;
    if(lineBreak||closing){
      line=[{text:'  '.repeat(depth)}];
      lines.push(line);
      lineBreak=false;
    }
    if(text==='{'||text==='['){
      if(next===(text==='{'?'}':']')){
        line.push({text:text+next});
        index++;
      }else{
        if(++depth>100)return;
        line.push({text});
        lineBreak=true;
      }
    }else if(text===','){
      line.push({text});
      lineBreak=true;
    }else if(text===':'){
      line.push({text:': '});
    }else{
      let kind:JsonToken['kind'];
      if(text.startsWith('"'))kind=next===':'?'key':'string';
      else if(/^-?\d/.test(text))kind='number';
      else if(!closing)kind='literal';
      line.push({text,kind});
    }
  }
  return lines;
}
