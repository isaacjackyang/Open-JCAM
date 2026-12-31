// Offline extraction. Each item retains the original page or DXF entity for review.
// No drawing is passed to the CAM geometry, NC or approval pipelines.
function factoryDrawingDocument(format,unit=null){
  return {format,unit,lines:[],pages:1,empty:[],omitted:0,length:0};
}
function factoryDrawingLine(doc,text,page,extra={}){
  const line=text.replace(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/gu," ").trim();
  if(!line)return;
  doc.length+=line.length;
  if(doc.length>180000||doc.lines.length>=4000||line.length>2048)
    throw Error("圖面文字過多，請分頁或只貼上待核對的標註。");
  doc.lines.push({page,text:line,...extra});
}
function factoryDrawingText(text){
  const doc=factoryDrawingDocument("TEXT");
  if(text.length>180000)throw Error("圖面文字過多，請分頁或只貼上待核對的標註。");
  for(const [i,line] of text.split(/\r\n?|\n/).entries())factoryDrawingLine(doc,line,i+1);
  return doc;
}

async function factoryDrawingPDF(bytes,pdf=globalThis.factoryDrawingPdf){
  if(!pdf?.getDocument)throw Error("此工作台未包含 PDF 讀取器，請貼上標註。");
  const doc=factoryDrawingDocument("PDF");
  // Pass only a byte array. Do not fetch fonts, CMaps, images or a worker URL.
  const task=pdf.getDocument({data:bytes,useWorkerFetch:false,disableFontFace:true,useSystemFonts:false,
    disableAutoFetch:true,disableRange:true,disableStream:true,useWasm:false,isEvalSupported:false,
    isOffscreenCanvasSupported:false,isImageDecoderSupported:false,enableXfa:false,verbosity:0});
  try{
    const reader=await task.promise;
    if(reader.numPages>32)throw Error("PDF 超過 32 頁，請先拆分。");
    doc.pages=reader.numPages;
    for(let page=1;page<=reader.numPages;page++){
      const p=await reader.getPage(page),before=doc.lines.length;
      let previous=null,line="",items=0;
      function flush(){
        factoryDrawingLine(doc,line,page);
        previous=null;line="";
      }
      // Separate distant annotations even when the PDF producer used a
      // single text object. Keep nearby split glyphs in the same callout.
      const stream=p.streamTextContent().getReader();
      try{
        for(;;){
          const {value,done}=await stream.read();
          if(done)break;
          for(const item of value.items){
            if(typeof item.str!=="string")continue;
            if(++items>50000)throw Error("PDF 文字過密，請分頁後重試。");
            if(previous){
              const [a,b,,,x,y]=previous.transform;
              const size=Math.hypot(a,b)||1,dx=item.transform[4]-x,dy=item.transform[5]-y;
              const gap=(dx*a+dy*b)/size-previous.width;
              if(Math.abs((dy*a-dx*b)/size)>.55*size||gap>1.8*size||gap<-.6*size)flush();
              else if(gap>.18*size)line+=" ";
            }
            line+=item.str;
            if(line.length>2048)throw Error("PDF 文字過密，請分頁後重試。");
            previous=item;
            if(item.hasEOL)flush();
          }
        }
        flush();
        if(doc.lines.length===before)doc.empty.push(page);
      }finally{
        await stream.cancel().catch(()=>{});
        p.cleanup();
      }
    }
    return doc;
  }finally{await task.destroy();}
}

// DXF annotations use a different subset of entities than dxfPaths, which
// converts centerlines to toolpaths. Read model-space annotations only.
function factoryDrawingDXF(text){
  const malformed=()=>{throw Error("DXF 群組或區段不完整，請匯出文字版 DXF。");};
  if(text.includes("\0")||text.length>12*1024*1024)malformed();
  const lines=text.replace(/^\uFEFF/,"").trimEnd().split(/\r\n?|\n/);
  if(lines.length%2||lines.length>500000)malformed();
  const doc=factoryDrawingDocument("DXF");
  let section="",type="",fields=[],index=0,done=false,unitNext=false;
  const circles=new Map();
  function group(i){
    if(!/^\s*\d+\s*$/.test(lines[i]))malformed();
    return [+lines[i],lines[i+1].trim()];
  }
  function rich(s){
    return s.replace(/\\U\+([\da-f]{4})/gi,(_,hex)=>String.fromCharCode(parseInt(hex,16)))
      .replace(/%%c/gi,"Ø").replace(/%%p/gi,"±").replace(/%%d/gi,"°")
      .replace(/\\P/g,"\n").replace(/\\S([^;^]{1,32})\^ *([^;]{1,32});/g,"$1/$2")
      .replace(/\\[AaCcFfHhQqTtWw][^;]{0,128};/g,"").replace(/[{}]/g,"");
  }
  function entity(){
    if(!type)return;
    const id=++index;
    const get=k=>fields.find(([c])=>c===k)?.[1];
    const number=k=>get(k)?Number(get(k)):NaN;
    const push=(s,extra={})=>factoryDrawingLine(doc,s,id,{entity:type,...extra});
    if(number(67)===1){doc.omitted++;return;}
    if(["TEXT","MTEXT","ATTRIB"].includes(type)){
      const s=fields.filter(([c])=>c===1||c===3).map(([,v])=>v).join("");
      for(const line of rich(s).split("\n"))push(line);
    }else if(type==="DIMENSION"){
      const base=Number.isInteger(number(70))?number(70)&15:-1;
      const override=rich(get(1)??""),measured=number(42);
      let value=measured;
      if(!Number.isFinite(value)&&(base===0||base===1)){
        const dx=number(14)-number(13),dy=number(24)-number(23);
        const angle=(number(50)||0)*Math.PI/180;
        value=base===1?Math.hypot(dx,dy):Math.abs(dx*Math.cos(angle)+dy*Math.sin(angle));
      }
      if(![0,1,3,4].includes(base)||!(value>0&&Number.isFinite(value))){
        if(override)push(override,{unbound:true});else doc.omitted++;
        return;
      }
      const display=override?override.replaceAll("<>",String(+value.toFixed(8))):String(+value.toFixed(8));
      const prefix=base===3&&!/[Ø⌀Φφ]/i.test(display)?"Ø":base===4&&!/^R/i.test(display)?"R":"";
      push(prefix+display,{measurement:value});
    }else if(type==="CIRCLE"&&number(40)>0&&Number.isFinite(number(40))){
      const dia=+(number(40)*2).toFixed(8);
      const item=circles.get(dia)??{id,count:0};
      item.count++;
      circles.set(dia,item);
    }else doc.omitted++;
  }
  for(let i=0;i<lines.length;i+=2){
    const [k,v]=group(i);
    if(k===0){
      entity();type="";fields=[];
      if(v==="SECTION"){
        if(section||i+3>=lines.length)malformed();
        const [code,name]=group(i+=2);
        if(code!==2||!name)malformed();
        section=name;
      }else if(v==="ENDSEC"){
        if(!section)malformed();
        section="";
      }else if(v==="EOF"){
        if(section||i!==lines.length-2)malformed();
        done=true;
      }else if(section==="ENTITIES")type=v;
    }else if(section==="HEADER"){
      if(unitNext&&k===70)doc.unit=Number(v)===4?"mm":Number(v)===1?"inch":"other";
      unitNext=k===9&&v==="$INSUNITS";
    }else if(type)fields.push([k,v]);
  }
  if(!done)malformed();
  for(const [dia,item] of circles){
    factoryDrawingLine(doc,item.count+" × Ø"+dia,item.id,{entity:"CIRCLE",unbound:true});
  }
  return doc;
}

async function factoryDrawingRead(file){
  if(!file||!file.size||file.size>12*1024*1024)throw Error("請選擇 12 MB 以內的 PDF、文字版 DXF 或 TXT。");
  const bytes=new Uint8Array(await file.arrayBuffer());
  if(/\.pdf$/i.test(file.name)){
    if(String.fromCharCode(...bytes.subarray(0,5))!=="%PDF-")throw Error("無效的 PDF 檔案。");
    return factoryDrawingPDF(bytes);
  }
  const text=new TextDecoder("utf-8",{fatal:true}).decode(bytes);
  if(/\.dxf$/i.test(file.name))return factoryDrawingDXF(text);
  if(/\.txt$/i.test(file.name))return factoryDrawingText(text);
  throw Error("請選擇 12 MB 以內的 PDF、文字版 DXF 或 TXT。");
}
