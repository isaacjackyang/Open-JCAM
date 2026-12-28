// Import geometry as separate strokes. Never attach an untrusted SVG node
// to the application document, and never infer cuts between subpaths.
function sketchSvgPaths(svg,height,origin) {
  const invalid=()=>{throw Error("請使用無變換的 SVG 線段、折線、矩形、圓、橢圓或單一子路徑。");};
  if(svg.length>1000000||/<!DOCTYPE|<!ENTITY/i.test(svg))invalid();
  const doc=new DOMParser().parseFromString(svg,"image/svg+xml");
  const root=doc.documentElement;
  if(root.localName!=="svg"||doc.querySelector("parsererror,[transform],[style],style,use,script,image,text"))invalid();
  const points=[];
  function number(e,key,def){
    const text=e.getAttribute(key);
    if(!text&&def!=null)return def;
    if(!text||!Number.isFinite(+text))invalid();
    return +text;
  }
  const whitelist=["svg","g","title","desc","line","polyline","polygon","rect","circle","ellipse","path"];
  const elements=[...root.querySelectorAll("*")];
  if(elements.length>512)invalid();
  for(const e of elements){
    const t=e.localName;
    if(!whitelist.includes(t)||t==="svg")invalid();
    if(["g","title","desc"].includes(t))continue;
    let path=[];
    if(t==="line")path=[[number(e,"x1",0),number(e,"y1",0)],[number(e,"x2",0),number(e,"y2",0)]];
    if(t==="polygon"||t==="polyline"){
      const values=e.getAttribute("points")?.trim().split(/[\s,]+/).map(Number);
      if(!values||values.length%2||values.length<4||values.length>16380||values.some(v=>!Number.isFinite(v)))invalid();
      for(let i=0;i<values.length;i+=2)path.push(values.slice(i,i+2));
      if(t==="polygon")path.push(path[0]);
    }
    if(t==="rect"){
      if(e.hasAttribute("rx")||e.hasAttribute("ry"))invalid();
      const x=number(e,"x",0),y=number(e,"y",0),w=number(e,"width"),h=number(e,"height");
      if(!(w>0&&h>0))invalid();
      path=[[x,y],[x+w,y],[x+w,y+h],[x,y+h],[x,y]];
    }
    if(t==="circle"||t==="ellipse"){
      const x=number(e,"cx",0),y=number(e,"cy",0),w=number(e,t==="circle"?"r":"rx"),h=number(e,t==="circle"?"r":"ry");
      if(!(w>0&&h>0))invalid();
      path=Array.from({length:513},(_,i)=>[x+w*Math.cos(i*Math.PI/256),y+h*Math.sin(i*Math.PI/256)]);
    }
    if(t==="path"){
      const data=e.getAttribute("d")??"";
      if(!/^\s*[Mm]/.test(data)||/[Mm]/.test(data.trim().slice(1))||/[Zz].*\S/.test(data.trim())||data.length>16000)invalid();
      const ref=document.createElementNS("http://www.w3.org/2000/svg","path");
      ref.setAttribute("d",data);
      if(!CSS.supports("d","path("+JSON.stringify(data)+")"))invalid();
      path=ref;
    }
    points.push(path);
    if(points.length>128)invalid();
  }
  const boxes=points.map(p=>{
    if(!Array.isArray(p)){
      // Detached paths can return a zero bounding box. Only the freshly
      // constructed path with validated numeric geometry enters the DOM.
      const stage=document.createElementNS("http://www.w3.org/2000/svg","svg");
      stage.style.cssText="position:fixed;visibility:hidden;pointer-events:none";
      stage.append(p);document.body.append(stage);
      try{return p.getBBox();}finally{stage.remove();}
    }
    const x=p.map(q=>q[0]),y=p.map(q=>q[1]);
    return {x:Math.min(...x),y:Math.min(...y),width:Math.max(...x)-Math.min(...x),height:Math.max(...y)-Math.min(...y)};
  });
  const min=Math.min(...boxes.map(b=>b.x)),max=Math.max(...boxes.map(b=>b.y+b.height));
  const span=max-Math.min(...boxes.map(b=>b.y))||Math.max(...boxes.map(b=>b.x+b.width))-min;
  if(!(span>0))invalid();
  const s=height/span;
  let budget=45000;
  return points.map(path=>{
    if(!Array.isArray(path)){
      const len=path.getTotalLength(), count=Math.ceil(len*s/.04);
      if(!(count>0)||count>8191||(budget-=count)<0)invalid();
      const ref=path;
      path=Array.from({length:count+1},(_,i)=>{const p=ref.getPointAtLength(len*i/count);return [p.x,p.y];});
    }
    return path.map(q=>[origin[0]+(q[0]-min)*s,origin[1]+(max-q[1])*s]);
  });
}

function sketchTextContours(text,height,origin,font) {
  if(!text.trim()||text.length>32)throw Error("請輸入 1 至 32 個字元。");
  const canvas=document.createElement("canvas"),ctx=canvas.getContext("2d",{willReadFrequently:true});
  const size=Math.min(480,Math.max(128,Math.ceil(height*40)));
  const style=size+"px "+font;
  ctx.font=style;
  const box=ctx.measureText(text);
  const w=canvas.width=Math.ceil(box.actualBoundingBoxLeft+box.actualBoundingBoxRight)+6;
  const h=canvas.height=Math.ceil(box.actualBoundingBoxAscent+box.actualBoundingBoxDescent)+6;
  if(w*h>5000000||h<7||w>16000)throw Error("字型輪廓過大或沒有筆畫。");
  ctx.font=style;
  ctx.fillText(text,3+box.actualBoundingBoxLeft,3+box.actualBoundingBoxAscent);
  const data=ctx.getImageData(0,0,w,h).data;
  const val=i=>data[4*i+3];
  // Marching squares at half-coverage. Interpolate actual edge crossings
  // so horizontal strokes and inner islands remain distinct contours.
  const paths=[], links=new Map(), corners=new Map();
  function edge(a,b){
    if(a>b)[a,b]=[b,a];
    const key=a*2+Number(b===a+w),t=(127.5-val(a))/(val(b)-val(a));
    if(!corners.has(key)){
      const x=a%w+(b===a+1?t:0),y=Math.floor(a/w)+(b===a+w?t:0);
      corners.set(key,[origin[0]+(x-2.5)*height/(h-6),origin[1]+(h-y-3.5)*height/(h-6)]);
    }
    return key;
  }
  function link(a,b){
    for(const [p,q] of [[a,b],[b,a]]){
      if(!links.has(p))links.set(p,[]);
      links.get(p).push(q);
    }
  }
  for(let y=1;y<h-1;y++)for(let x=1;x<w-1;x++){
    const p=x+y*w;
    const a=val(p)>127,b=val(p+1)>127,c=val(p+w+1)>127,d=val(p+w)>127;
    if(a===b&&b===c&&c===d)continue;
    const list=[];
    if(a!==b)list.push(edge(p,p+1));
    if(b!==c)list.push(edge(p+1,p+w+1));
    if(c!==d)list.push(edge(p+w,p+w+1));
    if(d!==a)list.push(edge(p,p+w));
    if(list.length===4){if(a)list.push(list.shift());link(list[2],list[3]);}
    link(list[0],list[1]);
    if(links.size>90000)throw Error("字型輪廓過大或沒有筆畫。");
  }
  for(const [start] of links){
    const path=[corners.get(start)];
    let prev=-1,current=start;
    do{
      const neighbors=links.get(current);
      if(neighbors?.length!==2)throw Error("文字輪廓未閉合。");
      const next=neighbors.find(id=>id!==prev);
      links.delete(current);
      prev=current;current=next;path.push(corners.get(current));
    }while(current!==start);
    paths.push(path);
  }
  return paths;
}

function sketchEngravePanel({source,button,label,field,select,load,numeric}) {
  // Piece marks use a compact line font. Every pen lift stays a separate stroke.
  function singleLine(text,h,[x,y]){
    const letters={
      A:"oacm gi",B:"oabfhg hlpo",C:"caom",D:"oabflpo",E:"caom ig",F:"cao ig",G:"caomih",
      H:"oa cm gi",I:"ac bp om",J:"ac cmpo",K:"oa cg gm",L:"aom",M:"oaecm",N:"oamc",O:"acmoa",
      P:"oacig",Q:"acmoa hq",R:"oacig hm",S:"cagimo",T:"ac bp",U:"aomc",V:"apc",W:"aohmc",
      X:"am co",Y:"ahc hp",Z:"acom","0":"acmoa co","1":"dbp om","2":"acigom","3":"acmo gi",
      "4":"agi cm","5":"cagimo","6":"caomig","7":"acp","8":"acmoa gi","9":"igacmo",
      "-":"gi","_":"om","/":"oc",".":"pn"," ":""
    };
    // Coordinates on a 2 × 4 lattice, top to bottom. Use separate strokes
    // for disconnected marks. The lower row o,p,m is deliberately ordered.
    const map={a:[0,4],b:[1,4],c:[2,4],d:[0,3],e:[1,3],f:[2,3],g:[0,2],h:[1,2],i:[2,2],
      j:[0,1],k:[1,1],l:[2,1],o:[0,0],p:[1,0],m:[2,0],n:[1.2,0],q:[2.4,-.4]};
    const paths=[];
    for(const ch of text.toUpperCase()){
      if(!Object.hasOwn(letters,ch))throw Error("單線字僅支援 A–Z、數字、空格及 . - _ /。");
      for(const line of letters[ch].split(" "))if(line)
        paths.push([...line].map(k=>[x+map[k][0]*h/4,y+map[k][1]*h/4]));
      x+=h*.8;
    }
    return paths;
  }
  const text=label(source,"雕刻文字",el("input"));
  text.maxLength=32;text.placeholder="CAM 01";
  const font=select(source,"字型輪廓",{"sans-serif":"Sans","serif":"Serif","monospace":"Mono",single:"單線字"});
  const serial=field(source,"流水號起始值",1,0,99999999);
  const count=field(source,"流水號組數",1,1,64);
  const spacing=field(source,"組距 Y (mm)",10,-10000,10000);
  source.append(el("p","以 # 表示流水號位數，例如 A### 會產生 A001。"));
  const height=field(source,"字高或圖高 (mm)",6,.1,1000);
  const x=field(source,"圖案 X (mm)",0,-10000,10000),y=field(source,"圖案 Y (mm)",0,-10000,10000);
  const origin=()=>[numeric(x),numeric(y)];
  source.append(el("p","文字採本機字型輪廓。SVG 依圖高縮放，DXF 保留原尺寸。各輪廓分開提刀，套用前請檢視預覽。"));
  button(source,"產生文字輪廓",()=>{
    const n=numeric(count),first=numeric(serial),delta=numeric(spacing),[x,y]=origin(),h=numeric(height);
    if(!Number.isInteger(first)||!Number.isInteger(n)||n>1&&(!text.value.includes("#")||Math.abs(delta)<.0001))
      throw Error("請用整數編號，多組刻字需包含 # 並指定非零組距。");
    const paths=[];
    if(n*text.value.length>128)throw Error("一次最多可建立 128 道草稿。");
    for(let i=0;i<n;i++){
      const line=text.value.replace(/#+/g,s=>String(first+i).padStart(s.length,"0"));
      const at=[x,y+i*delta];
      paths.push(...(font.value==="single"?singleLine(line,h,at):sketchTextContours(line,h,at,font.value)));
      if(paths.length>128)throw Error("一次最多可建立 128 道草稿。");
    }
    load(paths);
  });
  const file=label(source,"圖案檔",el("input"));
  file.type="file";file.accept=".svg,.dxf";
  const units=select(source,"DXF 單位",{auto:"依檔案",mm:"mm",inch:"inch"});
  button(source,"匯入 SVG / DXF",async()=>{
    const f=file.files[0];
    if(!f||!f.name.match(/\.(svg|dxf)$/i)||f.size>8000000)throw Error("請選擇小於 8 MB 的 SVG 或 DXF 檔。");
    const data=await f.text(), offset=origin();
    const paths=/\.svg$/i.test(f.name)?sketchSvgPaths(data,numeric(height),offset):
      dxfPaths(data,units.value,1).map(p=>p.points.map(q=>q.map((v,i)=>v+offset[i])));
    load(paths);
  });
}
