import {useLayoutEffect,useRef,useState} from 'react';

type Props={columns:{name:string}[];rows:(string|null)[][]};
const operations=['No aggregation','Sum','Mean','Count','Min','Max'];
function number(value:string|null){
  if(!value?.trim())return;
  const n=Number(value);
  if(Number.isFinite(n))return n;
}

export function ResultChart({columns,rows}:Props){
  const numeric=columns.map((_,i)=>i).filter(i=>rows.some(row=>number(row[i])!==undefined));
  const [label,setLabel]=useState(Math.max(0,columns.findIndex((_,i)=>!numeric.includes(i))));
  const [metric,setMetric]=useState(numeric.filter(i=>i!==label).at(-1)??numeric[0]??0);
  const [operation,setOperation]=useState(numeric.length?'Mean':'Count');
  const [type,setType]=useState('Bar');
  const container=useRef<HTMLDivElement>(null);
  const [size,setSize]=useState({width:500,height:180});
  useLayoutEffect(()=>{
    const observer=new ResizeObserver(([{contentRect}])=>setSize(contentRect));
    observer.observe(container.current!);
    return ()=>observer.disconnect();
  },[]);
  const groups=new Map<string|null,number[]>();
  const points:{label:string;value:number}[]=[];
  for(const row of rows){
    const key=row[label];
    const value=operation==='Count'?1:number(row[metric]);
    if(value===undefined)continue;
    if(operation===operations[0])points.push({label:key??'NULL',value});
    else{
      const list=groups.get(key)??[];
      list.push(value);
      groups.set(key,list);
    }
  }
  for(const [key,values] of groups){
    let value=values.reduce((sum,n)=>sum+n,0);
    if(operation==='Mean')value/=values.length;
    if(operation==='Max')value=Math.max(...values);
    if(operation==='Min')value=Math.min(...values);
    points.push({label:key??'NULL',value});
  }
  const width=Math.max(240,size.width),height=Math.max(120,size.height);
  const min=Math.min(0,...points.map(p=>p.value));
  const max=Math.max(0,...points.map(p=>p.value))||(min===0?1:0);
  const step=(width-82)/Math.max(1,points.length);
  const x=(i:number)=>62+(i+.5)*step;
  const y=(v:number)=>12+(height-42)*(max-v)/(max-min);
  const options=columns.map((c,i)=><option key={i} value={i}>{c.name}</option>);
  return <section className="chart">
    <div className="toolbar">
      <label>X <select aria-label="X axis" value={label} onChange={e=>setLabel(Number(e.target.value))}>{options}</select></label>
      <label>Y <select aria-label="Y axis" value={metric} onChange={e=>setMetric(Number(e.target.value))}>{options}</select></label>
      <select aria-label="Aggregation" value={operation} onChange={e=>setOperation(e.target.value)}>
        {operations.map(op=><option key={op}>{op}</option>)}
      </select>
      <select aria-label="Chart type" value={type} onChange={e=>setType(e.target.value)}><option>Bar</option><option>Line</option></select>
    </div>
    <div ref={container} className="plot">
      {!points.length?<p>Select a numeric Y axis or Count.</p>:
        <svg width={width} height={height} role="img" aria-label={columns[metric].name+' by '+columns[label].name}>
          {[0,1,2,3,4].map(i=>{
            const tick=min+(max-min)*i/4;
            return <g key={i}>
              <line x1={62} x2={width-20} y1={y(tick)} y2={y(tick)} stroke="currentColor" opacity={tick===0?.45:.15}/>
              <text x={55} y={y(tick)+4} textAnchor="end">{Number(tick.toPrecision(4))}</text>
            </g>;
          })}
          {type==='Line'&&<polyline points={points.map((p,i)=>x(i)+','+y(p.value)).join(' ')} fill="none" stroke="currentColor" strokeWidth="2"/>}
          {points.map((p,i)=><g key={i}>
            <title>{p.label+' · '+p.value}</title>
            {type==='Bar'?<rect x={x(i)-step*.35} y={Math.min(y(p.value),y(0))} width={step*.7} height={Math.abs(y(p.value)-y(0))}/>:
              <circle cx={x(i)} cy={y(p.value)} r="3"/>}
            {i%Math.ceil(85/step)===0&&<text x={x(i)} y={height-9} textAnchor="middle">{p.label.slice(0,10)}</text>}
          </g>)}
        </svg>}
    </div>
  </section>;
}
