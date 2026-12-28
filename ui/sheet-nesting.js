// Rectangular blank nesting. Pack the compensated cutter centerlines in integer
// micrometres so that neighboring common lines hit exactly the same coordinates.
function shopNest({width,height,margin,kerf,spacing,rotate,common,rows}){
  const dimension=(value,min=0)=>{
    const mm=shopNumber(value,min);
    shopRequire(Math.abs(mm*1000-Math.round(mm*1000))<1e-7,"排料尺寸最多三位小數");
    return Math.round(mm*1000);
  };
  const w=dimension(width,.001),h=dimension(height,.001),k=dimension(kerf,.001),border=dimension(margin);
  const inset=border+Math.ceil(k/2),gap=common?0:k+dimension(spacing);
  const available={x:inset,y:inset,w:w-2*inset+gap,h:h-2*inset+gap};
  const items=[];
  for(const [name,a,b,qty] of shopRows(rows,4,128)){
    const iw=dimension(a,.001)+k,ih=dimension(b,.001)+k,n=shopInteger(qty,1,256);
    shopRequire(name.length<=48 && items.length+n<=256,"每批最多 256 件，品名最多 48 字");
    for(let i=1;i<=n;i++)items.push({name,id:items.length+1,w:iw,h:ih});
  }
  items.sort((a,b)=>b.w*b.h-a.w*a.h||Math.max(b.w,b.h)-Math.max(a.w,a.h)||a.id-b.id);
  function split(free,used){
    const out=[];
    for(const r of free){
      const x=r.x+r.w,y=r.y+r.h,u=used.x+used.w,v=used.y+used.h;
      if(used.x>=x||used.y>=y||u<=r.x||v<=r.y){out.push(r);continue;}
      if(used.x>r.x)out.push({...r,w:used.x-r.x});
      if(used.y>r.y)out.push({...r,h:used.y-r.y});
      if(u<x)out.push({...r,x:u,w:x-u});
      if(v<y)out.push({...r,y:v,h:y-v});
    }
    return out.filter((r,i)=>!out.some((s,j)=>i!==j && s.x<=r.x&&s.y<=r.y&&s.x+s.w>=r.x+r.w&&s.y+s.h>=r.y+r.h &&
      (s.w>r.w||s.h>r.h||j<i)));
  }
  const sheets=[];
  for(const item of items){
    let best=null;
    for(let i=0;i<=sheets.length;i++){
      const candidates=sheets[i]?.free??[available];
      let rank=Infinity;
      for(const box of candidates)for(const spin of rotate&&item.w!==item.h?[false,true]:[false]){
        const bw=(spin?item.h:item.w)+gap,bh=(spin?item.w:item.h)+gap;
        const dx=box.w-bw,dy=box.h-bh;
        if(dx<0||dy<0)continue;
        const score=Math.min(dx,dy)*1e8+Math.max(dx,dy);
        if(score<rank){best={i,x:box.x,y:box.y,w:bw,h:bh,spin};rank=score;}
      }
      if(best)break;
    }
    if(!best)throw Error(uiText("第 {n} 件超過可用板面，請確認尺寸、刀徑與板邊。",{n:item.id}));
    if(best.i===sheets.length)sheets.push({parts:[],free:[available]});
    const sheet=sheets[best.i];
    sheet.free=split(sheet.free,best);
    const x=best.x,y=best.y,dx=best.w-gap,dy=best.h-gap;
    sheet.parts.push({id:item.id,name:item.name,rotation:best.spin?90:0,
      x:(x+k/2)/1000,y:(y+k/2)/1000,width:(dx-k)/1000,height:(dy-k)/1000,
      contour:[[x,y],[x+dx,y],[x+dx,y+dy],[x,y+dy],[x,y]].map(p=>p.map(n=>n/1000))});
  }
  for(const sheet of sheets){
    delete sheet.free;
    sheet.usage=100*sheet.parts.reduce((area,p)=>area+p.width*p.height,0)/(w*h/1e6);
    sheet.paths=common?shopNestUnite(sheet.parts):sheet.parts.map(p=>p.contour);
    const length=paths=>paths.reduce((sum,points)=>sum+points.slice(1).reduce((v,p,i)=>
      v+Math.hypot(p[0]-points[i][0],p[1]-points[i][1]),0),0);
    sheet.cutLength=shopRound(length(sheet.paths));
    sheet.sharedLength=shopRound(length(sheet.parts.map(p=>p.contour))-sheet.cutLength);
  }
  return {kind:"rectangular-sheet",version:1,width:w/1000,height:h/1000,margin:border/1000,kerf:k/1000,
    common,rotate,spacing:common?0:+spacing,sheets};
}

// Group edges by supporting line. A sweep over endpoints splits partial
// overlaps, emits each covered interval once and never traverses a free gap.
function shopNestUnite(parts){
  const cuts=[];
  for(const axis of [0,1]){
    const lines=new Map();
    for(const {contour} of parts)for(let i=1;i<contour.length;i++){
      const a=contour[i-1],b=contour[i],fixed=a[1-axis];
      if(fixed!==b[1-axis])continue;
      if(!lines.has(fixed))lines.set(fixed,new Map());
      const events=lines.get(fixed);
      for(const [x,v] of [[Math.min(a[axis],b[axis]),1],[Math.max(a[axis],b[axis]),-1]])
        events.set(x,(events.get(x)??0)+v);
    }
    for(const [line,events] of lines){
      let from,count=0;
      const point=x=>axis?[line,x]:[x,line];
      for(const [x,delta] of [...events].sort((a,b)=>a[0]-b[0])){
        if(!delta)continue;
        if(count)cuts.push({count,points:[point(from),point(x)]});
        from=x;count+=delta;
      }
    }
  }
  return cuts.sort((a,b)=>b.count-a.count).map(s=>s.points);
}

// R12 is the only DXF release that may omit the CLASSES, TABLES and OBJECTS sections.
// $INSUNITS is kept so importers do not have to guess between mm and inches.
function shopNestDXF(sheet){
  const out=[0,"SECTION",2,"HEADER",9,"$ACADVER",1,"AC1009",9,"$INSUNITS",70,4,0,"ENDSEC",0,"SECTION",2,"ENTITIES"];
  for(const line of sheet.paths)for(let i=1;i<line.length;i++){
    const [x,y]=line[i-1],[u,v]=line[i];
    out.push(0,"LINE",8,"CUT",10,x,20,y,30,0,11,u,21,v,31,0);
  }
  return [...out,0,"ENDSEC",0,"EOF",""].join("\r\n");
}
function shopNestSVG(job,sheet){
  const {width,height}=job;
  const paths=sheet.paths.map(line=>'<polyline points="'+line.map(p=>p.join(",")).join(" ")+'"/>').join("");
  return '<svg xmlns="http://www.w3.org/2000/svg" width="'+width+'mm" height="'+height+'mm" viewBox="0 0 '+width+' '+height+
    '"><g id="CUT" transform="translate(0 '+height+') scale(1 -1)" fill="none" stroke="#075c75" stroke-width=".1">'+paths+'</g></svg>';
}

// This is a new single-sheet workpiece, never appended to an unrelated model.
function shopNestProject(part,job,index,{toolId,depth,down,safe}){
  const tool=part.tools.find(t=>t.id===toolId);
  shopRequire(part.machine.model==="xyz" && tool?.role==="flat" && Math.abs(tool.diameter_mm-job.kerf)<1e-9,
    "建立排料工件須使用 XYZ 銑床，所選平刀直徑須等於切縫寬度");
  const sheet=job.sheets[index];
  shopRequire(sheet.paths.length<=128,"單板超過 128 道工序，請縮小批量或匯出向量檔");
  const thickness=shopNumber(depth,.001,tool.flute_mm);
  const layer=shopNumber(down,.001,thickness),clearance=shopNumber(safe,.001);
  const setup={id:"sheet",wcs:part.setups[0].wcs,origin_mm:part.setups[0].origin_mm.slice(),
    model_origin_mm:[0,0,0],model_axes:[[1,0,0],[0,1,0],[0,0,1]],escape:"Z"};
  const post=projectPost(part);
  const operations=sheet.paths.map((path,i)=>{
    const job=newMethod("centerline");
    job.post=post;
    Object.assign(job.parameters,{dia:tool.diameter_mm,depth:thickness,down:layer,safe:clearance,path});
    return {id:"CUT"+(i+1),tool:tool.id,setup:setup.id,job,manual_tool:true};
  });
  const project={version:1,kind:"part",name:part.name+"-S"+(index+1),project_post:post,
    machine:structuredClone(part.machine),tools:[structuredClone(tool)],operations,setups:[setup],
    inspection_stock:{min_mm:[0,0,-thickness],max_mm:[job.width,job.height,0],pitch_mm:Math.max(.1,Math.ceil(Math.max(job.width,job.height)/80)/10)}};
  if(part.material_id)project.material_id=part.material_id;
  if(part.speed_level)project.speed_level=part.speed_level;
  return project;
}

function shopNestPane(root,c){
  const {part,section,block,action,field,table,select}=c;
  const panel=section(root,"矩形板材排料","使用板材左下角為 XY 原點。座標單位為 mm，板邊保留量從刀具掃掠外緣起算。共邊時成品之間相隔一個切縫，重疊段只切一次。");
  const row=block(panel);
  const width=field(row,"板寬 X mm",150),height=field(row,"板高 Y mm",100),margin=field(row,"板邊保留量 mm",3);
  const kerf=field(row,"切縫寬度 mm",4),spacing=field(row,"兩刀間餘料 mm",2);
  const rotate=field(row,"允許轉向 90°",true,"checkbox"),common=field(row,"共邊切割",true,"checkbox");
  spacing.disabled=true;
  common.onchange=()=>{spacing.disabled=common.checked;};
  const rows=field(block(panel),"每列填品名、寬、高、數量","A,40,25,4\nB,20,16,3","area");
  const report=block(root,"shop-report");
  panel.oninput=()=>report.replaceChildren();
  c.file(panel,"匯入排料 CSV",".csv,.txt",raw=>{rows.value=raw;report.replaceChildren();},64000);
  if(part.cad)action(panel,"加入工件外框",()=>{
    const {lo,hi}=modelBounds(part.cad);
    const size=hi.map((n,i)=>Math.ceil((n-lo[i])*1000)/1000);
    rows.value+=(rows.value.trim()?"\n":"")+[part.name.replace(/[,\t;，\n]/g,"-").slice(0,48),size[0],size[1],1].join(",");
    report.replaceChildren();
  });
  action(panel,"計算板材排料",()=>{
    report.replaceChildren();
    const job=shopNest({width:width.value,height:height.value,margin:margin.value,kerf:kerf.value,spacing:spacing.value,
      rotate:rotate.checked,common:common.checked,rows:rows.value});
    const list=Object.fromEntries(job.sheets.map((s,i)=>[i,uiText("第 {n} 板，共 {count} 板",{n:i+1,count:job.sheets.length})]));
    const selected=select(block(report),"選擇板材",list);
    const view=block(report,"sheet-layout");
    function render(){
      view.replaceChildren();
      const index=+selected.value,sheet=job.sheets[index];
      view.append(el("p",uiText("共 {parts} 件 · 利用率 {usage}% · 切割長 {length} mm · 共邊節省 {saved} mm",{
        parts:sheet.parts.length,usage:sheet.usage.toFixed(2),length:sheet.cutLength,saved:sheet.sharedLength})));
      const boxes=[{id:"",lo:[0,0],hi:[job.width,job.height],color:"#607383"},
        ...sheet.parts.map(p=>({id:"",lo:[p.x,p.y],hi:[p.x+p.width,p.y+p.height]}))];
      shopPlot(view,boxes,sheet.paths,sheet.parts.map(p=>({name:p.id,xy:[p.x+p.width/2,p.y+p.height/2]})));
      table(view,["編號","品名","X mm","Y mm","寬 mm","高 mm","旋轉角度 °"],sheet.parts.map(p=>[p.id,p.name,p.x,p.y,p.width,p.height,p.rotation]));
      const prefix=part.name+"-S"+(index+1);
      action(view,"下載刀心 DXF",()=>downloadText(prefix+".dxf",shopNestDXF(sheet),"image/vnd.dxf"));
      action(view,"下載刀心 SVG",()=>downloadText(prefix+".svg",shopNestSVG(job,sheet),"image/svg+xml"));
      action(view,"儲存整批排料",()=>c.save("nesting",job));
      const tools=part.tools.filter(t=>t.role==="flat" && Math.abs(t.diameter_mm-job.kerf)<1e-9);
      if(!tools.length||part.machine.model!=="xyz"){
        view.append(el("p","建立排料工件須使用 XYZ 銑床，所選平刀直徑須等於切縫寬度"));return;
      }
      view.append(el("p","每條中心線建立一道工序。新工件沿用第一個裝夾的機台原點，以板面為 Z0。未帶入舊工件治具，請核對夾持、刀具和下刀條件。"));
      const settings=block(view);
      const tool=select(settings,"排料平刀",Object.fromEntries(tools.map(t=>[t.id,t.id+" · Ø"+t.diameter_mm])));
      const depth=field(settings,"板厚與切深 mm",2),down=field(settings,"每層深度 mm",1),safe=field(settings,"排料淨空 mm",5);
      action(view,"計算並下載單板工件",async()=>{
        const next=shopNestProject(part,job,index,{toolId:tool.value,depth:depth.value,down:down.value,safe:safe.value});
        checkWorkpieceFile(next);
        await nativeCall("plan",next);
        c.active();
        downloadText(prefix+".part.json",JSON.stringify(next,null,2),"application/json");
      },true);
    }
    selected.onchange=render;render();
  },true);
}
