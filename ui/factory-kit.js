// Offline evidence kit, ZIP32 with stored entries. File names are controlled
// by the writer; project metadata and NC are never interpreted as paths.
function factoryKitZip(files){
  const encoder=new TextEncoder(),crcTable=new Uint32Array(256),seen=new Set();
  for(let i=0;i<256;i++){
    let n=i;
    for(let j=0;j<8;j++)n=(n>>>1)^(n&1?0xedb88320:0);
    crcTable[i]=n;
  }
  let local=0,directory=0;
  const rows=files.map(({name,bytes})=>{
    if(!/^[A-Za-z0-9][A-Za-z0-9_.-]{0,80}$/.test(name)||seen.has(name)||!(bytes instanceof Uint8Array))
      throw Error("工作包檔名或內容無效。");
    seen.add(name);
    const title=encoder.encode(name);
    const row={title,bytes,offset:local};
    local+=30+title.length+bytes.length;directory+=46+title.length;
    return row;
  });
  if(rows.length>128||local+directory+22>64*1024*1024)throw Error("工作包過大，請縮小工單範圍。");
  const out=new Uint8Array(local+directory+22),view=new DataView(out.buffer);
  const u16=(off,n)=>view.setUint16(off,n,true),u32=(off,n)=>view.setUint32(off,n,true);
  let dir=local;
  for(const {title,bytes,offset} of rows){
    let crc=0xffffffff;
    for(const b of bytes)crc=(crc>>>8)^crcTable[(crc^b)&255];
    crc=(crc^0xffffffff)>>>0;
    const fields=start=>{
      u16(start,20);u16(start+2,0x0800);u16(start+8,33); // 1980-01-01
      u32(start+10,crc);u32(start+14,bytes.length);u32(start+18,bytes.length);
      u16(start+22,title.length);
    };
    u32(offset,0x04034b50);fields(offset+4);
    out.set(title,offset+30);out.set(bytes,offset+30+title.length);
    u32(dir,0x02014b50);u16(dir+4,20);fields(dir+6);u32(dir+42,offset);
    out.set(title,dir+46);dir+=46+title.length;
  }
  u32(dir,0x06054b50);u16(dir+8,rows.length);u16(dir+10,rows.length);
  u32(dir+12,directory);u32(dir+16,local);
  return out;
}

async function factoryKitDigest(bytes){
  const buf=await crypto.subtle.digest("SHA-256",bytes);
  return [...new Uint8Array(buf)].map(b=>b.toString(16).padStart(2,"0")).join("");
}

async function factoryKitMode(state,plan,q,programs){
  const r=plan.route?.result,c=q.collision,project=plan.project??r?.project;
  const hash=x=>typeof x==="string"&&/^[a-f0-9]{64}$/.test(x);
  const same=(a,b)=>a===b||JSON.stringify(a)===JSON.stringify(b);
  const empty=a=>Array.isArray(a)&&a.length===0;
  const blocked=x=>x?.allowed===true||x?.virtual_only===false||x?.blocked===true||x?.error||
    ["blocked","failed","collision","near","error","invalid"].includes(x?.status);
  const stop="diagnostic";
  if(!Array.isArray(programs)||!programs.length||programs.length>32||blocked(plan)||blocked(r)||blocked(q)||
     r?.verified!==true||r.virtual_only!==true||q.virtual_only!==true||q.allowed!==false||
     !["review","unknown"].includes(q.status)||!r.revision||r.revision!==q.revision||
     !hash(state.cad?.sha256)||state.cad.sha256!==q.drawing||state.cad.sha256!==project?.cad?.sha256||
     !same(state.cad.exchange_placement,project.cad.exchange_placement)||!same(programs,r.programs)||
     !["review","unknown"].includes(c?.status)||c.virtualOnly!==true||c.issues!==0||c.programs!==programs.length||
     !(Number.isSafeInteger(c.segments)&&c.segments>0)||blocked(c)||blocked(q.exact)||blocked(q.grid)||
     plan.jobs?.some?.(blocked)||q.loads?.some?.(l=>l.stops?.length)||
     programs.length!==project.setups?.length||programs.length!==plan.route?.setups?.length)return stop;
  const ids=new Set(),ops=new Set(),encoder=new TextEncoder();
  let size=0,index=0;
  for(const [i,p] of programs.entries()){
    const prev=programs[i-1];
    if(!p?.id||ids.has(p.id)||p.id!==project.setups[i].id||p.id!==plan.route.setups[i].id||
       blocked(p)||!p.revision||p.verified!==true||!Array.isArray(p.ops)||!p.ops.length||
       p.machine_near||p.guard?.status!=="clear"||!p.stock?.before_sha256||!p.stock.after_sha256||
       prev&&(p.depends_on!==prev.revision||p.stock.before_sha256!==prev.stock.after_sha256)||
       !hash(p.nc_sha256)||typeof p.nc!=="string"||!p.nc.trim()||p.nc.includes("\0")||
       (size+=p.nc.length)>4*1024*1024)return stop;
    ids.add(p.id);
    for(const o of p.ops){
      const op=project.operations?.[index++];
      if(blocked(o)||!o?.id||ops.has(o.id)||!o.tool||!o.method||o.id!==op?.id||p.id!==op.setup||
         o.tool!==op.tool||o.method!==op.job?.method)return stop;
      ops.add(o.id);
    }
  }
  if(index!==project.operations.length)return stop;
  for(const p of programs)if(await factoryKitDigest(encoder.encode(p.nc))!==p.nc_sha256)return stop;
  // Unknown quality may expose a watermarked, escaped HTML table only.
  if(q.status==="unknown"||state.demo)return "listing";
  if(!empty(plan.issues)||!empty(r.blockers)||!empty(q.issues)||!empty(q.walls)||!q.grid||q.grid.unverified||q.grid.outside||q.grid.missing||q.grid.excess||!empty(state.scan?.unresolved)||
     !empty(state.scan?.warnings)||!Number.isSafeInteger(q.total)||q.total<=0||q.total!==q.checked||
     c.status!=="review"||q.exact?.status!=="review"||q.exact.source!=="explicit"||
     [q.exact.gouge_mm3,q.exact.missing_mm3,q.exact.excess_mm3,q.exact.contacts].some(n=>n!==0)||
     r.inferred_stock||r.inferred_setups?.length||r.virtual_tools?.length||r.strategy?.issues?.length||
     state.library?.pending||state.vise?.assumed||state.issues?.length||state.stockWarnings?.length||
     programs.some(p=>p.guard.shank_assumed!==false||!empty(p.scope?.not_checked)))return stop;
  return "preview";
}

async function factoryKit(state,plan={},quality={}){
  const q=quality??{},r=plan.route?.result??{},project=plan.project??r.project??{};
  const list=x=>Array.isArray(x)?x:[];
  const programs=list(plan.programs??r.programs),encoder=new TextEncoder(),files=[];
  const scalar=x=>typeof x==="string"?x.slice(0,2048):typeof x==="boolean"||Number.isFinite(x)?x:null;
  const fields=(x,names)=>Object.fromEntries(names.split(" ").map(k=>[k,scalar(x?.[k])]));
  const texts=x=>list(x).map(scalar).filter(v=>typeof v==="string");
  const vector=x=>Array.isArray(x)&&x.length===3&&x.every(Number.isFinite)?x.slice():null;
  const checks=()=>JSON.stringify([state.cad?.sha256,state.cad?.exchange_placement,state.meta,state.order?.qty,
    state.groups,state.measurements,state.blank,state.library?.pending,state.vise,state.guard,state.scan?.setups,
    plan.cost,plan.alternatives,
    state.issues,state.stockWarnings,state.scan?.unresolved,state.scan?.warnings,
    plan.route?.key,plan.route?.setups,r.revision,r.verified,r.virtual_only,r.blockers,r.programs,plan.programs,
    plan.issues,plan.blocked,plan.status,plan.allowed,plan.virtual_only,plan.jobs,project.operations,project.setups,project.tools,q]);
  const stamp=checks();
  const t=s=>typeof uiText==="function"?uiText(s):s;
  const encode=s=>encoder.encode(s);
  const put=(name,s)=>files.push({name,bytes:encode(s)});
  const mode=await factoryKitMode(state,plan,q,programs);
  const base={version:1,virtual_only:true,allowed:false,demo:!!state.demo,mode,
    drawing:scalar(state.meta?.drawing),revision:scalar(state.meta?.revision),model:scalar(state.cad?.sha256),
    route:scalar(plan.route?.key),process:scalar(r.revision),material:scalar(state.meta?.material),quantity:scalar(state.order?.qty)};
  const write=(name,x)=>put(name,JSON.stringify({...base,...x},null,2)+"\n");
  const stock=fields(state.blank,"kind width height thickness allowance diameter grip");
  const support=fields(state.blank?.support,"width length height clear stock");
  const frames=list(plan.route?.setups).length?plan.route.setups:list(project.setups);
  const setups=frames.map((s,i)=>{
    const p=programs[i];
    return {id:scalar(s.id),model_origin_mm:vector(s.model_origin_mm),model_axes:list(s.model_axes).map(vector),
      program:scalar(p?.name),digest:scalar(p?.nc_sha256),wcs:scalar(p?.wcs??s.wcs),origin_mm:vector(p?.origin_mm),
      guard:scalar(p?.guard?.status),issues:texts(p?.scope?.not_checked)};
  });
  const tools=list(project.tools??state.source?.tools).map(a=>fields(a,"id slot role diameter_mm flute_mm stickout_mm shank_diameter_mm holder_diameter_mm holder_length_mm remaining_min"));
  const operations=programs.flatMap(p=>list(p?.ops).map(o=>({side:scalar(p.id),...fields(o,"id method tool group cut_minutes")})));
  const jobs=list(plan.jobs).map(j=>({...fields(j,"id feature stage side method tool"),dependsOn:typeof j.dependsOn==="string"?[j.dependsOn]:texts(j.dependsOn)}));
  const inspection=list(state.measurements).map(m=>fields(m,"id side group hole location nominal min max"));
  // Make empty inspection sheets useful without inventing tolerances or
  // carrying actual readings into a new lot. Coordinates follow the route.
  for(const frame of frames)for(const group of list(frame.groups))for(const h of list(group.holes)){
    if(![h.x,h.y,h.dia].every(Number.isFinite)||!h.id)continue;
    if(inspection.some(m=>m.side===frame.id&&m.hole===h.id))continue;
    inspection.push({id:"Ø · "+h.id,side:scalar(frame.id),group:scalar(group.no),hole:scalar(h.id),
      location:"X "+h.x+" Y "+h.y,nominal:h.dia,min:null,max:null,source:"cad"});
  }
  for(const s of list(state.scan?.setups))for(const p of list(s.pockets)){
    if(Number.isFinite(p.depth)&&p.depth>0&&p.face)
      inspection.push({id:"ΔZ · "+p.face,side:scalar(s.id),location:scalar(p.face),nominal:p.depth,min:null,max:null,source:"cad"});
  }
  const coverage=list(q.coverage).map(v=>({...fields(v,"id side label"),required:texts(v.required),ops:texts(v.ops),missing:texts(v.missing)}));
  const cost=fields(plan.cost,"total unit margin known_cost total_s");
  const alternatives=list(plan.alternatives).map(a=>({...fields(a,"key seconds status"),total:scalar(a.cost?.total??a.cost)}));
  const issues=[...new Set([plan.issues,r.blockers,q.issues,state.issues,state.stockWarnings,q.collision?.reasons].flatMap(texts))];
  const safety={status:scalar(q.status)??"unknown",checked:scalar(q.checked),total:scalar(q.total),issues,remedies:texts(q.remedies),
    collision:{...fields(q.collision,"status programs segments issues"),first:fields(q.collision?.first,"side op tool line kind component body partial")},
    exact:fields(q.exact,"status source missing_mm3 excess_mm3 gouge_mm3 contacts"),
    grid:fields(q.grid,"count missing excess outside unverified"),coverage};
  write("setups.json",{datum:scalar(state.meta?.datum),stock,support,setups});
  write("tools.json",{tools});write("operations.json",{operations,jobs});
  write("inspection.json",{inspection});write("quality.json",safety);
  write("cost.json",{cost,alternatives});
  const warning=t("僅供虛擬覆核，禁止上機");
  const format=x=>Array.isArray(x)?x.join(", "):x==null?"—":typeof x==="number"?String(+x.toFixed(5)):String(x);
  const esc=x=>format(x).replace(/[&<>"']/g,s=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[s]))
    .replace(/[\u202a-\u202e\u2066-\u2069]/gu,"");
  const heading=title=>"<h2>"+esc(t(title))+"</h2>";
  const title=esc(t("整件編程工作包"));
  const page=body=>'<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src \'none\'; style-src \'unsafe-inline\'"><title>'+title+
    '</title><style>body{margin:24px auto;padding:0 20px;max-width:1040px;color:#173850;font:14px/1.5 system-ui,sans-serif;overflow-wrap:anywhere}header{font-weight:750;background:#fff1dc;border-left:5px solid #ad4800;color:#893802;padding:12px}h2{font-size:17px;margin:20px 0 4px;break-after:avoid}table{border-collapse:collapse;width:100%;table-layout:fixed;font-size:12px}td,th{border:1px solid #c4d6df;padding:6px;text-align:left}tr{break-inside:avoid}th{background:#ecf4f7}code{white-space:pre-wrap}small{color:#97310b}a{color:#006567}@media print{body{margin:0;padding:0}@page{margin:12mm}}</style></head><body><header>'+
    esc(warning)+" · "+esc(mode)+(base.demo?" · DEMO":"")+"</header><h1>"+title+" · "+esc(base.drawing)+" / "+esc(base.revision)+"</h1>"+body+
    "<footer>"+esc(warning)+"</footer></body></html>";
  const table=(labels,rows)=>"<table><thead><tr>"+labels.map(l=>"<th>"+esc(t(l))+"</th>").join("")+
    "</tr></thead><tbody>"+rows.map(row=>"<tr>"+row.map(cell=>"<td>"+esc(cell)+"</td>").join("")+"</tr>").join("")+"</tbody></table>";
  const notes=items=>"<ul>"+items.map(s=>"<li>"+esc(s)+"</li>").join("")+"</ul>";
  let preview="";
  if(mode!=="diagnostic"){
    const sections=[];
    for(const [i,p] of programs.entries()){
      const lines=p.nc.split(/\r\n|\r|\n/);
      if(lines.length>150000)throw Error("工作包過大，請縮小工單範圍。");
      const label=String(i+1).padStart(2,"0");
      const lineList=lines.map((line,n)=>"<small>PREVIEW "+label+" / "+(n+1)+"</small>  "+esc(line)).join("\n");
      sections.push("<h2>"+esc(p.id)+" · "+esc(p.name)+"</h2><p>"+esc(p.nc_sha256)+"</p><code>"+lineList+"</code>");
      if(mode==="preview")put(label+".nc.txt",warning+"\n"+lines.map((s,n)=>"PREVIEW "+(n+1)+" | "+s).join("\n"));
    }
    put("programs.html",page(sections.join("")));
    preview='<a href="programs.html">'+esc(t("檢視有行號的程式預覽"))+"</a>";
  }
  put("index.html",page(
    "<p>"+esc([base.material,base.quantity+" pcs",base.route].join(" · "))+"</p><p>SHA-256 · "+esc(base.model)+"</p>"+
    heading("品質與覆核範圍")+table(["狀態","已核對","防撞","移動段數","實體差集"],[
      [safety.status,format(safety.checked)+" / "+format(safety.total),safety.collision.status,safety.collision.segments,safety.exact.status]])+
    (preview||"<p>"+esc(t("僅含診斷資料，未附程式。"))+"</p>")+
    (safety.collision.first.op?table(["面","工序","刀號","NC"],[[safety.collision.first.side,safety.collision.first.op,
      safety.collision.first.tool,safety.collision.first.line]]):"")+notes(issues)+notes(safety.remedies)+
    heading("素材與裝夾")+table(["素材","成品外框 mm","單邊餘量 mm","夾持高度 mm","墊塊 mm","定位基準"],[
      [stock.kind,[stock.width,stock.height,stock.thickness].map(format).join(" × "),stock.allowance,stock.grip,
       [support.length,support.width,support.height].map(format).join(" × "),scalar(state.meta?.datum)]])+
    table(["面","模型原點 mm","工件座標系","回讀原點 mm","程式","防撞"],setups.map(s=>[s.id,s.model_origin_mm,s.wcs,s.origin_mm,s.program,s.guard]))+
    heading("分面工序")+table(["面","工序","工法","刀號","切削 分"],(operations.length?operations:jobs).map(o=>[o.side,o.id,o.method,o.tool,o.cut_minutes]))+
    heading("刀具")+table(["刀號","刀位","刀徑 mm","刃長 mm","伸出 mm","刀柄直徑 mm","剩餘 分"],tools.map(a=>[a.id,a.slot,a.diameter_mm,a.flute_mm,a.stickout_mm,a.holder_diameter_mm,a.remaining_min]))+
    heading("特徵與檢驗")+table(["面","特徵","工序","未涵蓋"],coverage.map(f=>[f.side,f.id,f.ops,f.missing]))+
    table(["面","測點","位置","公稱值","下限","上限","實測"],inspection.map(m=>[m.side,m.id,m.location??m.hole,m.nominal,m.min,m.max,""]))+
    heading("內部估價")+table(["整批成本","合格件單價","預估批次毛利","已知成本"],[[cost.total,cost.unit,cost.margin,cost.known_cost]])+
    table(["方案","時間 秒","整批成本","狀態"],alternatives.map(a=>[a.key,a.seconds,a.total,a.status]))));
  const entries=await Promise.all(files.map(async f=>({name:f.name,bytes:f.bytes.length,sha256:await factoryKitDigest(f.bytes)})));
  if(checks()!==stamp)throw Error("匯出期間工單已變更，請重新核對。");
  write("manifest.json",{kind:"factory_kit",created:new Date().toISOString(),status:safety.status,entries});
  return factoryKitZip(files);
}
