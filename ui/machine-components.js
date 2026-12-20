// The dialog edits an isolated copy. Save it back to the profile's existing
// controls in one action, so cancel, pending drafts and JSON import agree.
function machineComponentsEditor(m, codes, dialect, save) {
  const dialog=el("dialog",undefined,"spindle-editor machine-components"),form=el("form");
  const tabs=el("div",undefined,"row"), layout=el("div",undefined,"spindle-layout");
  const side=el("div"), panel=el("div"), model=el("div",undefined,"spindle-model");
  const hint=el("p",undefined,"editor-hint"), summary=el("output",undefined,"spindle-coordinates");
  const foot=el("div",undefined,"row"), error=el("p",undefined,"error");
  error.setAttribute("role","alert");
  const title="機件、碰撞與控制訊號";
  dialog.setAttribute("aria-label",uiText(title));
  side.append(model,summary,hint);
  layout.append(side,panel);
  form.append(el("h2",title),tabs,layout,error,foot);
  dialog.append(form);
  let view, tab=0, selected=0, step=0;
  const frames={fixed:"固定",x_slide:"X 滑座",xy_slide:"XY 滑座",spindle:"主軸",table_a:"A 軸轉台",table_ac:"A/C 轉台",chuck_c:"C 軸卡盤",table:"工作台"};
  const ids=()=>m.bodies.map(b=>b.id);
  const invalid=msg=>{throw Error(uiText(msg));};
  function action(host,name,fn){
    const b=el("button",name);b.type="button";
    b.onclick=()=>{error.textContent="";try{fn();}catch(e){error.textContent=e.message;}};
    host.append(b);return b;
  }
  function field(host,label,obj,key,values,change){
    const l=el("label",label), input=el(values?"select":"input");
    const numeric=typeof obj[key]==="number";
    input.setAttribute("aria-label",uiText(label));
    if(values)choices(input,values,obj[key]);
    else{
      input.type=numeric?"number":"text";input.value=obj[key]??"";
      if(numeric){input.required=true;input.step="any";}
    }
    input.oninput=()=>{
      if(!input.validity.valid)return;
      obj[key]=numeric?(values?Number(input.value):input.valueAsNumber):input.value;
      change?.(obj[key]);paint();
    };
    l.append(input);host.append(l);
    return input;
  }
  function toggle(host,label,state,update){
    const l=el("label",undefined,"row"), box=el("input");
    box.type="checkbox";box.checked=state;
    box.onchange=()=>{
      if(!form.reportValidity()){box.checked=!box.checked;return;}
      update(box.checked);show();
    };
    l.append(box,el("span",label));host.append(l);
  }
  function card(title){
    const h=el("div",undefined,"spindle-install");
    if(title)h.append(el("strong",title));
    panel.append(h);return h;
  }
  function grid(host){
    const g=el("div",undefined,"grid");host.append(g);return g;
  }
  function vector(host,v){
    const g=grid(host);
    for(const [i,axis] of [..."XYZ"].entries())field(g,axis+" mm",v,i);
  }
  function bounds(obj){
    vector(card("最小座標"),obj.min_mm);
    vector(card("最大座標"),obj.max_mm);
  }
  function paint(){
    const arm=m.tool_changer;
    const boxes=m.bodies.map((b,index)=>({...twinBox(b.id,b.min_mm,b.max_mm,[95,141,160]),index}));
    if(arm){
      const p=arm.path_mm[step]||arm.path_mm[0];
      boxes.push({...twinBox("tool_changer",arm.min_mm,arm.max_mm,[208,139,45],v=>v.map((x,k)=>x+p[k])),index:m.bodies.length});
    }
    model.hidden=!view||!boxes.length;
    if(!model.hidden)view.update(boxes,tab===2&&arm?m.bodies.length:selected);
    summary.textContent=uiText("機件 {n} · 檢查 {pairs} 組 · 排除 {skip} 組",{n:m.bodies.length,pairs:m.collision_pairs.length,skip:m.excluded_pairs?.length??0});
    hint.textContent=uiText("預覽顯示各機件的局部包圍盒。換刀臂使用機台座標，實際位置與干涉請在數位雙生確認。");
  }
  function member(obj,key,id,on){
    const set=new Set(obj[key]||[]);
    if(on)set.add(id);else set.delete(id);
    obj[key]=[...set];
  }
  function rename(old,id){
    for(const list of [m.fixture_clearance_bodies,m.tool_changer?.bodies,...m.collision_pairs,...m.excluded_pairs??[]]){
      if(list)for(let i=0;i<list.length;i++)if(list[i]===old)list[i]=id;
    }
  }
  function components(){
    const bar=el("div",undefined,"row");panel.append(bar);
    const row=m.bodies[selected];
    if(row){
      const menu=el("select");menu.setAttribute("aria-label",uiText("選擇機件"));
      choices(menu,ids(),selected);
      menu.onchange=()=>{
        if(!form.reportValidity()){menu.value=selected;return;}
        selected=Number(menu.value);show();
      };bar.append(menu);
    }
    action(bar,"新增機件",()=>{
      if(!form.reportValidity())return;
      let i=1;while(ids().includes("body"+i))i++;
      selected=m.bodies.push({id:"body"+i,frame:"fixed",min_mm:[0,0,0],max_mm:[10,10,10]})-1;show();
    });
    if(!row)return;
    action(bar,"移除機件",()=>{
      const id=row.id;
      if([...m.collision_pairs,...m.excluded_pairs??[]].some(v=>v.includes(id))||m.tool_changer?.bodies.includes(id)||m.fixture_clearance_bodies?.includes(id))
        invalid("請先解除此機件的配對和檢查設定。");
      m.bodies.splice(selected,1);selected=0;show();
    });
    const g=grid(card());
    const input=field(g,"機件 ID",row,"id");
    // Remap references only after a complete, unique identifier is entered.
    input.oninput=()=>{
      const v=input.value.trim();
      input.setCustomValidity(!v||["holder","shank","tool_changer"].includes(v)||m.bodies.some(b=>b!==row&&b.id===v)?uiText("機件 ID 無效或重複。"):"");
    };
    input.onchange=()=>{
      if(!input.reportValidity())return;
      const name=input.value.trim();rename(row.id,name);row.id=name;
      bar.querySelector("select").selectedOptions[0].textContent=name;
      paint();
    };
    field(g,"隨動座標系",row,"frame",frames);
    toggle(panel,"與場景治具檢查間隙",m.fixture_clearance_bodies?.includes(row.id),on=>member(m,"fixture_clearance_bodies",row.id,on));
    bounds(row);
    toggle(panel,"使用凸包頂點",!!row.convex_vertices_mm,on=>{
      if(on)row.convex_vertices_mm=Array.from({length:8},(_,j)=>row.min_mm.map((v,i)=>j&(1<<i)?row.max_mm[i]:v));
      else delete row.convex_vertices_mm;
    });
    row.convex_vertices_mm?.forEach((v,i)=>{
      const h=card("#"+(i+1));vector(h,v);
      if(row.convex_vertices_mm.length>4)action(h,"移除頂點",()=>{row.convex_vertices_mm.splice(i,1);show();});
    });
    if(row.convex_vertices_mm?.length<128)action(panel,"增加頂點",()=>{row.convex_vertices_mm.push([...row.min_mm]);show();});
  }
  function pairs(){
    toggle(panel,"遺漏配對時阻擋輸出",!!m.require_complete_pairs,on=>{if(on)m.require_complete_pairs=true;else delete m.require_complete_pairs;});
    const near=card();
    toggle(near,"檢查近接距離",m.near_mm!=null,on=>{if(on)m.near_mm=1;else delete m.near_mm;});
    if(m.near_mm!=null)field(near,"近接距離 mm",m,"near_mm");
    const all=ids();
    if(!all.length){panel.append(el("p","請先新增機件。"));return;}
    const choose=el("select");choose.setAttribute("aria-label",uiText("基準機件"));
    choices(choose,all,selected);choose.onchange=()=>{selected=Number(choose.value);show();};panel.append(choose);
    const a=all[selected],h=grid(card("碰撞配對"));
    for(const b of [...all,"holder","shank"].filter(v=>v!==a)){
      const matches=p=>p.includes(a)&&p.includes(b);
      const state={mode:m.collision_pairs.some(matches)?"yes":m.excluded_pairs?.some(matches)?"skip":"unset"};
      field(h,b,state,"mode",{yes:"檢查",skip:"明確排除",unset:"未設定"},value=>{
        for(const key of ["collision_pairs","excluded_pairs"])if(m[key])m[key]=m[key].filter(p=>!matches(p));
        if(value==="yes")m.collision_pairs.push([a,b]);
        if(value==="skip")(m.excluded_pairs??=[]).push([a,b]);
      });
    }
  }
  function changer(){
    toggle(panel,"啟用換刀臂掃掠",!!m.tool_changer,on=>{
      if(on)m.tool_changer={min_mm:[-5,-5,-5],max_mm:[5,5,5],path_mm:[[0,0,0],[20,0,0],[0,0,0]],segment_s:[1,1],bodies:ids()};
      else delete m.tool_changer;
      step=0;
    });
    const arm=m.tool_changer;if(!arm)return;
    const victims=card("換刀臂檢查對象");
    for(const id of ids())toggle(victims,id,arm.bodies.includes(id),on=>member(arm,"bodies",id,on));
    bounds(arm);
    const path=card("換刀路徑（首尾相接）");
    const pos=el("select");choices(pos,arm.path_mm.map((_,i)=>"#"+(i+1)),step);
    pos.setAttribute("aria-label",uiText("換刀路徑點"));
    pos.onchange=()=>{
      if(!form.reportValidity()){pos.value=step;return;}
      step=Number(pos.value);show();
    };path.append(pos);
    const last=arm.path_mm.length-1;
    if(step<last){
      vector(path,arm.path_mm[step]);
      if(step===0)path.oninput=()=>{arm.path_mm[last]=[...arm.path_mm[0]];};
      field(path,"到下一點的秒數",arm.segment_s,step);
      if(last<64)action(path,"插入中點",()=>{
        if(!form.reportValidity())return;
        const p=arm.path_mm[step].map((x,i)=>(x+arm.path_mm[step+1][i])/2);
        arm.path_mm.splice(step+1,0,p);
        const dt=arm.segment_s[step]/2;arm.segment_s.splice(step,1,dt,dt);step++;show();
      });
      if(step>0&&last>2)action(path,"刪除路徑點",()=>{
        arm.path_mm.splice(step,1);
        arm.segment_s.splice(step-1,2,arm.segment_s[step-1]+arm.segment_s[step]);step--;show();
      });
    }else path.append(el("p","終點隨起點更新。"));
  }
  function signals(){
    const row=el("div",undefined,"row");panel.append(row);
    action(row,"新增 NC 巨集",()=>{
      if(!form.reportValidity())return;
      let code=100;while(m.macros.some(v=>v.code===code||v.id==="m"+code)||codes.some(v=>v.code==="M"+code))code++;
      m.macros.push({id:"m"+code,code,input:0,level:1,timeout_s:5});show();
    });
    toggle(panel,"模擬 PLC 回應",!!m.virtual_plc,on=>{if(on)m.virtual_plc=[];else delete m.virtual_plc;});
    const levels={0:"0",1:"1"};
    for(const [i,v] of m.macros.entries()){
      const h=card("M"+v.code),g=grid(h);
      const plc=m.virtual_plc?.find(a=>a.id===v.id);
      field(g,"巨集 ID",v,"id",null,id=>{if(plc)plc.id=id;});
      field(g,"M 碼號碼",v,"code");
      field(g,"輸入腳位（-1 不等待）",v,"input");
      field(g,"要求電位",v,"level",levels);field(g,"逾時秒數",v,"timeout_s");
      toggle(h,"設定預估耗時",v.expected_s!=null,on=>{if(on)v.expected_s=0;else delete v.expected_s;});
      if(v.expected_s!=null)field(h,"預估耗時（秒）",v,"expected_s");
      if(m.virtual_plc){
        toggle(h,"提供回應",!!plc,on=>{
          if(on)m.virtual_plc.push({id:v.id,input:Math.max(0,v.input),level:v.level,delay_s:0});
          else m.virtual_plc=m.virtual_plc.filter(a=>a!==plc);
        });
        if(plc){
          const response=grid(h);
          field(response,"回應腳位",plc,"input");field(response,"回應電位",plc,"level",levels);field(response,"延遲秒數",plc,"delay_s");
        }
      }
      action(h,"刪除巨集",()=>{m.macros.splice(i,1);if(plc)m.virtual_plc=m.virtual_plc.filter(a=>a!==plc);show();});
    }
  }
  function actions(){
    if(dialect==="grbl")panel.append(el("p","GRBL 不支援自訂裝夾動作。"));
    else action(panel,"新增裝夾動作",()=>{
      let i=100;while(codes.some(v=>v.code==="M"+i||v.action==="action"+i)||m.macros.some(v=>v.code===i))i++;
      codes.push({action:"action"+i,code:"M"+i,purpose:"",phase:"idle",completion:"controller_ack",signal:"",mutex:""});show();
    });
    for(const [i,v] of codes.entries()){
      const h=card(v.code),g=grid(h);
      for(const key of ["action","code","purpose","phase","completion","signal","mutex"]){
        const enums=S.properties.m_codes.items.properties[key].enum;
        field(g,fieldNames[key],v,key,enums&&Object.fromEntries(enums.map(s=>[s,words[s]])));
      }
      action(h,"刪除動作",()=>{codes.splice(i,1);show();});
    }
  }
  function validate(){
    const names=ids();
    const refs=[...m.fixture_clearance_bodies??[],...m.tool_changer?.bodies??[]];
    if(new Set(names).size!==names.length||refs.some(id=>!names.includes(id)))invalid("機件 ID 無效或重複。");
    for(const b of [...m.bodies,...m.tool_changer?[m.tool_changer]:[]]){
      if(b.min_mm.some((x,i)=>x>=b.max_mm[i])||b.convex_vertices_mm?.some(v=>v.some((x,i)=>x<b.min_mm[i]||x>b.max_mm[i])))
        invalid("請檢查機件的座標範圍和凸包頂點。");
    }
    const arm=m.tool_changer;
    if(arm&&(!arm.bodies.length||arm.segment_s.length+1!==arm.path_mm.length||arm.path_mm[0].some((x,i)=>x!==arm.path_mm.at(-1)[i])))
      invalid("換刀路徑須閉合，並指定檢查對象。");
    const seen=new Set();
    for(const p of [...m.collision_pairs,...m.excluded_pairs??[]]){
      const k=JSON.stringify([...p].sort());
      if(seen.has(k)||p[0]===p[1]||p.some(id=>![...names,"holder","shank"].includes(id)))invalid("請檢查碰撞配對。");
      seen.add(k);
    }
    if(m.virtual_plc?.some(v=>!m.macros.some(a=>a.id===v.id&&a.input>=0)))invalid("PLC 回應必須對應等待信號的巨集。");
  }
  function show(){
    panel.replaceChildren();error.textContent="";
    [...tabs.children].forEach((v,i)=>v.setAttribute("aria-pressed",String(tab===i)));
    [components,pairs,changer,signals,actions][tab]();paint();
  }
  ["機件外形","碰撞配對","換刀臂","巨集與 PLC","裝夾動作"].forEach((s,i)=>action(tabs,s,()=>{if(form.reportValidity()){tab=i;show();}}));
  action(foot,"取消",()=>dialog.close());
  const apply=el("button","套用機件設定","primary");apply.type="submit";foot.append(apply);
  form.onsubmit=e=>{
    e.preventDefault();
    try{validate();save(m,codes);dialog.close();}catch(ex){error.textContent=ex.message;}
  };
  dialog.onclose=()=>{view?.dispose();dialog.remove();};
  document.body.append(dialog);dialog.showModal();
  try{view=CAM_VIEW.spindlePreview(model,i=>{if(!form.reportValidity())return;if(i<m.bodies.length){selected=i;tab=0;}else tab=2;show();},mountCoordinateAxes);}
  catch{model.hidden=true;}
  show();
}
