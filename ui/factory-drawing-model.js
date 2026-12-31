// Numeric agreement is a clue about nominal geometry, never inspection
// evidence. Do not infer a dimension's axis from a nearby value in the CAD.
function factoryDrawingParse(doc,units="auto"){
  const entries=[],identified=new Set();
  const clean=s=>s.replace(/″/g," inch").normalize("NFKC").replace(/[Φφ⌀ø]/g,"Ø").replace(/[−–]/g,"-")
    .replace(/\+\s*\/\s*-/g,"±").replace(/(\d),(?=\d)/g,"$1.").trim();
  function detect(s){
    if(/(?:\bmm\b|\dmm\b|毫米|公厘)/i.test(s))identified.add("mm");
    if(/(?:\binch(?:es)?\b|\d\s*(?:in(?:ch(?:es)?)?\b|")|英寸|英吋)/i.test(s))identified.add("inch");
  }
  if(doc.unit)identified.add(doc.unit);
  for(const line of doc.lines)detect(clean(line.text));
  const mixed=identified.has("mm")&&identified.has("inch");
  const unit=mixed?null:units!=="auto"?units:identified.size===1?[...identified][0]:null;
  const scale=unit==="inch"?25.4:unit==="mm"?1:null;
  function emit(line,kind,values={}){
    if(entries.length>=600)throw Error("標註超過 600 項，請只貼上待核對的區域。");
    entries.push({line,kind,unit,scale,...values});
  }
  function dimension(line,kind,value,tail,extra={}){
    if(!(value>0&&Number.isFinite(value)))return emit(line,"unsupported");
    const s=tail.replace(/(?:mm|in|inch|inches)\b|毫米|公厘|英寸|英吋|"/gi,"").trim();
    let min=value,max=value;
    const equal=s.match(/^±\s*(\d+(?:\.\d+)?|\.\d+)/);
    const limits=s.match(/^([+-]?\s*(?:\d+(?:\.\d+)?|\.\d+))\s*(?:\/|\s)\s*([+-]?\s*(?:\d+(?:\.\d+)?|\.\d+))/);
    let rest=s;
    if(equal){
      min-=Number(equal[1]);max+=Number(equal[1]);rest=s.slice(equal[0].length);
    }else if(limits&&/[+-]/.test(limits[0])){
      max+=Number(limits[1].replace(/\s/g,""));min+=Number(limits[2].replace(/\s/g,""));
      rest=s.slice(limits[0].length);
    }
    if(kind==="hole"){
      const depth=rest.match(/(?:DEPTH|DEEP|深度?|↧)\s*[:=]?\s*(\d+(?:\.\d+)?)/i);
      if(depth){extra.depth=Number(depth[1]);rest=rest.replace(depth[0],"");}
      const thru=/(?:THRU|THROUGH|貫穿|通孔)/i;
      if(thru.test(rest)&&/(BLIND|盲孔)/i.test(rest))return emit(line,"unsupported");
      if(thru.test(rest))extra.through=true;
      else if(depth||/(BLIND|盲孔)/i.test(rest))extra.through=false;
      rest=rest.replace(/THRU|THROUGH|貫穿|通孔|BLIND|盲孔|HOLES?/gi,"");
    }
    const ambiguous=!!rest.trim()||min>max||min<0||max>1e7||extra.depth===0||
      (extra.through&&extra.depth!=null)||line.unbound;
    emit(line,kind,{value,min,max,ambiguous,...extra});
  }
  for(const line of doc.lines){
    for(const part of clean(line.text).split(/[;|]/)){
      const s=part.trim();
      if(!s)continue;
      const tag=s.match(/^(DRAWING(?:\s+NO\.?)?|DWG(?:\s+NO\.?)?|REV(?:ISION)?|MATERIAL|MATL|圖號|版次|材料|材質)\s*[:= ]\s*(.{1,128})$/i);
      if(tag){
        const kind=/^(REV|版次)/i.test(tag[1])?"revision":/^(MAT|材料|材質)/i.test(tag[1])?"material":"drawing";
        emit(line,kind,{label:tag[2].trim()});continue;
      }
      const surface=s.match(/(?:\bR[az]|粗糙度)\s*[:=]?\s*(\d+(?:\.\d+)?)/i);
      if(surface)emit(line,"roughness",{value:+surface[1]});
      if(/(?:^|[\s×x-])M\s*\d+(?:\.\d+)?(?:\s*[×x]\s*[\d.]+)?/i.test(s)){
        emit(line,"thread");continue;
      }
      if(/(?:GD&T|POSITION|公差|平面度|平行度|垂直度|位置度|同軸度|⌖|⏥|∥|⊥|⌯|◎|TOLERANCE)/i.test(s)){
        emit(line,"tolerance");continue;
      }
      const box=s.match(/^(?:SIZE|OVERALL|外形|外型|外框|尺寸|L\s*[×x]\s*W\s*[×x]\s*[HT])\s*[:= ]\s*([\d.]+)\s*[x×]\s*([\d.]+)\s*[x×]\s*([\d.]+)\s*(?:mm|inch|in)?$/i);
      if(box){
        for(const [i,key] of ["x","y","z"].entries())dimension(line,key,+box[i+1],"");
        continue;
      }
      const axis=s.match(/^(X|Y|Z|LENGTH|WIDTH|THICKNESS|THK|長度?|寬度?|厚度?)\s*[:= ]\s*([\d.]+)(.*)$/i);
      if(axis){
        const kind=/^(X|LENGTH|長)/i.test(axis[1])?"x":/^(Y|WIDTH|寬)/i.test(axis[1])?"y":"z";
        dimension(line,kind,+axis[2],axis[3]);continue;
      }
      const dia=s.match(/^(?:(\d+)\s*[×x-]\s*)?(?:Ø|DIA\.?|孔徑|直徑)\s*[:=]?\s*([\d.]+)(.*)$/i);
      if(dia){
        const count=dia[1]?Number(dia[1]):null;
        dimension(line,line.entity==="CIRCLE"?"circle":"hole",+dia[2],dia[3],{count});continue;
      }
      if(surface)continue;
      if(/^(?:R|半徑)\s*\d/i.test(s)){emit(line,"radius");continue;}
      const plain=s.match(/^([\d.]+)(.*)$/);
      if(plain)dimension(line,"linear",+plain[1],plain[2]);
      else if(/[±Ø↧]|[A-Za-z]\d+\s*[+-]/.test(s)||line.entity==="DIMENSION")emit(line,"unsupported");
    }
  }
  return {unit,entries,mixed};
}

function factoryDrawingCompare(parsed,state){
  const bounds=state?.cad?.bounds_mm;
  const size=Array.isArray(bounds)&&bounds.length===2?[0,1,2].map(i=>bounds[1]?.[i]-bounds[0]?.[i]):[];
  const scan=state?.scan,holes=new Map();
  let partial=!Array.isArray(scan?.setups)||!scan.setups.length||!!scan?.unresolved?.length;
  if(Array.isArray(scan?.setups)){
    for(const setup of scan.setups){
      if(!Array.isArray(setup.holes)){partial=true;continue;}
      for(const h of setup.holes){
        if(!h.id||!Number.isFinite(h.dia)||typeof h.through!=="boolean"){partial=true;continue;}
        if(!holes.has(h.id))holes.set(h.id,h);
      }
    }
  }
  const rows=parsed.entries.map(entry=>{
    const {kind,value,min,max,scale,depth,through,count,line}=entry;
    const row=(status,reason,observed={})=>({entry,status,reason,...observed});
    const unknown=(reason,observed)=>row("unknown",reason,observed);
    if(["drawing","material","revision"].includes(kind)){
      const recorded=state?.meta?.[kind]?.trim();
      if(!recorded)return unknown("metadata");
      return row(recorded===entry.label?"candidate":"mismatch","metadata",{recorded});
    }
    if(!["x","y","z","hole"].includes(kind))return unknown(kind);
    if(!scale)return unknown("units");
    if(entry.ambiguous||(count!=null&&(!Number.isSafeInteger(count)||count<1)))return unknown("annotation");
    if(line.measurement!=null&&Math.abs(value-line.measurement)>1e-5)return unknown("override");
    const fits=n=>n>=min*scale-1e-6&&n<=max*scale+1e-6;
    if(kind!=="hole"){
      const actual=size["xyz".indexOf(kind)];
      if(!Number.isFinite(actual)||actual<=0)return unknown("geometry");
      return row(fits(actual)?"candidate":"mismatch","envelope",{actual});
    }
    if(partial)return unknown("partial");
    const matching=[...holes.values()].filter(h=>fits(h.dia)&&(through==null||through===h.through));
    if(matching.some(h=>h.kind!=="hole"))return unknown("stepped");
    if(depth!=null&&matching.some(h=>!Number.isFinite(h.top)||!Number.isFinite(h.bottom)))return unknown("partial");
    const found=matching.filter(h=>depth==null||Math.abs(h.top-h.bottom-depth*scale)<=1e-6);
    const observed={count:found.length,ids:found.map(h=>h.id)};
    if(found.length<(count??1))return row("mismatch","count",observed);
    if(found.length>(count??1))return unknown("subset",observed);
    return row("candidate","count",observed);
  });
  return {rows,size,holes:holes.size,partial,
    mismatch:rows.filter(r=>r.status==="mismatch").length,
    unknown:rows.filter(r=>r.status==="unknown").length,
    candidate:rows.filter(r=>r.status==="candidate").length};
}
