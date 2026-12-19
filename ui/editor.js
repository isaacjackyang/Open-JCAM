const byId = id => document.getElementById(id);
const S = CAM_SCHEMA, machines = S['x-machines'], posts = S['x-posts'], modes = S['x-operations'];
const fields = S.properties.options.properties;
const nodes = {machine:byId('machine'),post:byId('post'),operation:byId('op')};
const titles = ['裝夾概覽','加工選項','刀庫與刀具','機台 M 碼','後處理與驗證','加工模擬','多軸運動','車銑交接','曲面精加工','曲面五軸','工法庫','零件專案','STEP / IGES 模型','機台設定檔','車床'];
const fieldNames = {holder_diameter_mm:'刀柄外徑 mm',holder_length_mm:'刀柄長度 mm',holder_chamfer_mm:'刀柄前端導角軸向長度 mm',holder_chamfer_angle_deg:'導角與刀軸夾角 °',id:'刀具實例 ID',type:'刀具類型',slot:'實體刀位',diameter_mm:'刀徑／刀桿外徑 (mm)',overhang_mm:'伸出量 (mm)',offset:'補正號',remaining_min:'剩餘壽命 (min)',sister:'姊妹刀群組',action:'動作識別碼（英文小寫）',code:'機台 M 碼',purpose:'用途',phase:'允許的起始狀態',completion:'完成條件',signal:'完成信號名稱',mutex:'互斥資源群組'};
const words = {endmill:'平刀',ballmill:'球刀',drill:'鑽頭',turn_insert:'車刀片組件',live_axial:'軸向動力刀',live_radial:'徑向動力刀',idle:'待機',turning:'主軸車削',c_indexed:'C 軸定位完成',c_interp:'C 軸伺服插補',milling:'銑削',controller_ack:'控制器確認',signal:'等待具名信號'};
let page=8, group='', search='', editing=null;
const initial=()=>({version:1,machine:'xyz',post:'linuxcnc',operation:'mill',options:{},tools:[],m_codes:[]});
let config=structuredClone(CAM_EXAMPLE.setup);
const optionCache=new Map(), toolCache=new Map(), codeCache=new Map();
const key=c=>[c.machine,c.post,c.operation].join('/'), pair=c=>[c.machine,c.post].join('/');
function el(tag,text,cls){const e=document.createElement(tag);if(text!==undefined)e.textContent=text;if(cls)e.className=cls;return e;}
function note(message,error=false){const n=byId('status');n.textContent=message;n.classList.toggle('error',error);}
function choices(control,values,current){control.replaceChildren();for(const [value,label] of Object.entries(values)){const o=el('option',label);o.value=value;control.append(o);}control.value=current;}
function subset(obj,keys){return Object.fromEntries(keys.map(k=>[k,obj[k]]));}
const profileBinding = new WeakMap();
function scopedKey(id, context) { return id ? id + ":" + context : context; }
function remember() {
  const id = profileBinding.get(config);
  optionCache.set(scopedKey(id,key(config)),config.options);
  toolCache.set(scopedKey(id,config.machine),config.tools);
  codeCache.set(scopedKey(id,pair(config)),config.m_codes);
}
function value(k){return config.options[k]??fields[k].default;}
function active(p){return (!p['x-modes']||p['x-modes'].includes(config.operation))&&(!p['x-axis']||machines[config.machine].axes.includes(p['x-axis']))&&Object.entries(p['x-when']||{}).every(([k,vals])=>vals.includes(value(k)));}
function activateContext(next){
  remember();
  const p=preferredMachine();
  const id=p && next.machine===p.architecture && next.post===p.post ? p.id : null;
  const options=optionCache.get(scopedKey(id,key(next))) || {};
  config={...next, options:id?machineOptions(p,next.operation,options):options,
    tools:toolCache.get(scopedKey(id,next.machine)) || [],
    m_codes:codeCache.get(scopedKey(id,pair(next))) || structuredClone(id?p.m_codes:[])};
  if(id)profileBinding.set(config,id);
}
function changeContext(field,val){
  if(page===10&&field==='post')methodDrafts.get(methodKey).post=val;
  const next={...config,[field]:val};
  if(next.machine!=='xyz'&&next.post==='grbl')next.post='linuxcnc';
  const allowed=machines[next.machine].modes;
  if(!allowed.includes(next.operation))next.operation=allowed[0];
  activateContext(next);
  note('已切換至此機台與工序的設定。');render();
}
function semantics(c){
  const reserved=new Set([0,1,2,3,4,5,6,7,8,9,19,30,98,99]);
  const ids=new Set(),slots=new Set(),actions=new Set(),codes=new Set();
  for(const t of c.tools){
    const error=holderStepError(t);if(error)return error;
    if(ids.has(t.id)||slots.has(t.slot))return '刀具 ID 與實體刀位各自必須唯一。';
    if(c.machine==="xz"&&["live_axial","live_radial"].includes(t.type))return "XZ 車床不支援動力刀或 C 軸。";
    if(!isLathe(c.machine)&&['turn_insert','grooving','thread_turn','live_axial','live_radial'].includes(t.type))return '所選機台沒有車銑刀塔。';
    if(t.assembly)try{checkToolLibrary([projectToolFromSetup(t)]);}catch(e){return e.message;}
    ids.add(t.id);
    for(let i=0;i<(t.assembly?.occupied_slots??1);i++){
      if(slots.has(t.slot+i))return "刀庫內有重疊的刀位。";
      slots.add(t.slot+i);
    }
  }
  for(const m of c.m_codes){
    if(actions.has(m.action)||codes.has(m.code))return '同一配對中的動作識別碼與 M 碼各自必須唯一。';
    if(reserved.has(Number(m.code.slice(1))))return '此號碼已保留給控制器基本動作，請使用經機台文件確認的專用碼。';
    if(c.machine==="xz"&&["c_indexed","c_interp"].includes(m.phase))return "XZ 車床不支援動力刀或 C 軸。";
    if(!isLathe(c.machine)&&['turning','c_indexed','c_interp'].includes(m.phase))return '此機台沒有指定的車銑狀態。';
    if(isLathe(c.machine)&&m.phase==='milling')return '請選車削、C 軸定位、插補或待機狀態。';
    actions.add(m.action);codes.add(m.code);
  }
  return '';
}
function problem(c){if(c?.options?.cut_direction==='both')c.options.cut_direction='zigzag';// v0.10 renamed 'both' to match the method catalog
  if(!CAM_VALIDATE(c)){let e=CAM_VALIDATE.errors[0];return '設定格式或機型能力不符 '+(e.instancePath||'/')+' '+e.message;}return semantics(c);}
// CAD, simulation and surface work all live inside the workpiece project; the
// sidebar only carries machine-wide settings, like a slicer's preset panel.
const navigation = [
  ["設定與資源", [1,13,4,3,2]],
];
// The header carries the project workflow, one numbered stage per step; machine resources and
// advanced tools share one menu. Each stage opens the view for that step of the same project.
const workflowStages = [["setup","設定"],["tools","刀具"],["cad","工序"],["simulation","模擬"],["nc","輸出"]];
const resourceMenu = [
  ["機台資源", [[13,"機台設定檔"],[4,"後處理與驗證"],[3,"機台 M 碼"],[2,"刀庫與刀具"],[1,"加工選項"]]],
  ["進階工具", [[14,"車床"],[9,"曲面五軸"],[6,"多軸運動"],[7,"車銑交接"],[5,"加工模擬"],[10,"工法庫"]]],
];
function currentStage() {
  if (page === 12) return cadTwinMode ? "simulation" : "cad";
  if (page === 11) return ({operations: "cad", stock: "simulation"})[projectStage] ?? projectStage;
  return null;
}
function workspaceTabs(host) {
  host.replaceChildren();host.className="ws-bar";
  const part=partDraft, active=currentStage();
  const flow=el("div",undefined,"ws-group ws-flow");flow.setAttribute("role","group");flow.setAttribute("aria-label","工作流程");host.append(flow);
  const unfinished=part.operations.some(op=>treeStatus(part,op)[0]!=="ok")||partToolpathDrafts(part).length>0;
  const hidden=(node)=>{node.setAttribute("aria-hidden","true");return node;};
  workflowStages.forEach(([stage,title],i)=>{
    if(i)flow.append(hidden(el("span","›","ws-arrow")));
    const b=el("button",undefined,"ws-stage");b.type="button";
    b.append(hidden(el("span",String(i+1),"ws-num")),el("span",title));
    if(stage==="tools")b.append(hidden(el("span",String(part.tools.length),"ws-count")));
    if(stage==="cad"){
      b.append(hidden(el("span",String(part.operations.length),"ws-count")));
      if(unfinished){const dot=hidden(el("span",undefined,"ws-dot"));b.title="有未計算、已修改或須重選幾何的刀路";b.append(dot);}
    }
    b.setAttribute("aria-current",active===stage?"step":"false");
    b.disabled=!part.operations.length&&(stage==="simulation"||stage==="nc");
    b.onclick=()=>switchProjectStage(stage);
    flow.append(b);
  });
  const group=el("div",undefined,"ws-group ws-resources");group.setAttribute("role","group");group.setAttribute("aria-label","機台資源與進階工具");host.append(group);
  const more=el("details",undefined,"ws-more"),summary=el("summary","機台資源與工具"),menu=el("div",undefined,"ws-menu");
  more.classList.toggle("current",page!==11&&page!==12);more.append(summary,menu);group.append(more);
  resourceMenu.forEach(([name,items],k)=>{
    if(k)menu.append(el("hr"));
    menu.append(el("h4",name));
    for(const [target,title] of items){
      const b=el("button",title);b.type="button";b.setAttribute("aria-current",page===target?"page":"false");
      b.onclick=()=>{more.open=false;gotoPage(target);};menu.append(b);
    }
  });
  more.ontoggle=()=>{if(more.open){const r=summary.getBoundingClientRect();menu.style.left=Math.min(r.left,innerWidth-190)+"px";menu.style.top=r.bottom+"px";}};
  more.onkeydown=e=>{
    if(e.key!=="Escape" || !more.open)return;
    e.preventDefault();
    e.stopPropagation();
    more.open=false;
    summary.focus({preventScroll:true});
  };
}
document.addEventListener("click",e=>{for(const d of document.querySelectorAll(".ws-more[open]"))if(!d.contains(e.target))d.open=false;});
const navExpanded = new Map();
let projectGuide=null;
function gotoPage(i) {
  if (!applyPendingStock()) return;
  search="";group="";
  if(i===10){openMethod(methodKey);return;}
  if(i===9){openOrientation(orientationDraft,orientationName);return;}
  if(i===11)projectStage="operations";
  page=i;render();
}
function render(){
  cancelView();
  if(document.body.dataset.page && document.body.dataset.page!==String(page))note("");
  nodes.machine.closest('.context').style.display=page>=11?'none':'';
  byId('save').hidden=page>=11;
  nodes.machine.parentElement.hidden=nodes.post.parentElement.hidden=page===1;
  choices(nodes.machine,Object.fromEntries(Object.entries(machines).map(([k,m])=>[k,m.name])),config.machine);
  choices(nodes.post,Object.fromEntries(Object.entries(posts).filter(([k])=>k!=='grbl'||config.machine==='xyz')),config.post);
  choices(nodes.operation,subset(modes,machines[config.machine].modes),config.operation);
  workspaceTabs(byId("workspace"));
  const content=byId('content');
  content.classList.toggle('orca-form',[0,1,2,3,4,11,13].includes(page));
  document.body.dataset.page=page;
  const parent=navigation.find(([,pages])=>pages.includes(page))?.[0]??"工件專案";
  const heading=el("h1",page===12?({mill:"CAD 加工工作區",lathe:"車床工作區",combined:"車銑複合工作區"})[machineMode(partDraft.machine.model)]:titles[page]);content.replaceChildren(heading);
  if(page>=11&&page!==13)heading.className="sr-only";
  if(page===11||page===12){recordProjectHistory();projectToolbar(content);}
  // Project pages place the illustrated guide in their properties column.
  projectGuide=null;
  if(page!==1&&page!==14){
    const guide=page===11?({nc:"post",stock:"stock",setup:"setup",tools:"holder"}[projectStage]??pageGuideKeys[page]):pageGuideKeys[page];
    if(page===11||page===12)projectGuide=settingGuide(guide);else content.append(settingGuide(guide));
  }
  if(page===13)machineManager(content);
  if(page===5)machining(content);
  if(page===6)axisView(content);
  if(page===7)turnView(content);
  if(page===8)surfacePanel(content);
  if(page===9)orientationPanel(content);
  nodes.machine.disabled=nodes.operation.disabled=page===10;
  nodes.post.disabled=page===10 && !CAM_METHODS.methods[methodKey].linear_nc && config.post==='linuxcnc';
  if(page===10)methodPanel(content);
  if(page===11){
    nodes.machine.disabled=nodes.operation.disabled=nodes.post.disabled=true;
    const layout=el("div",undefined,"project-layout"),tree=el("aside",undefined,"cam-tree"),panel=el("section",undefined,"project-main");
    content.append(layout);layout.append(tree,panel);featureTree(tree,partDraft.cad??null,true);partPanel(panel);
    if(projectGuide)panel.append(projectGuide);
  }
  if(page===12)cadWorkspace(content);
  if(page===14){nodes.machine.disabled=nodes.operation.disabled=nodes.post.disabled=true;lathePanel(content);}
  if(page===0)overview(content);
  if(page===1||page===4)options(content,page===4);
  if(page===2||page===3)records(content,page===2?'tools':'m_codes');
}
function overview(content){
  const m=machines[config.machine],grid=el('div',undefined,'grid');
  content.append(el('p','先確認軸配置與工序，再設定走刀、備刀與機台動作。'),el('h2',m.name+' · '+m.axes.split('').join(' / ')),grid);
  for(const [title,detail] of [['工件側',m.work_chain],['刀具側',m.tool_chain],['裝刀位置',m.magazine+' · 已登錄 '+config.tools.length+' 把']]){
    const tile=el('div',undefined,'tile');tile.append(el('strong',title),el('span',detail));grid.append(tile);
  }
  content.append(el('h2','工序能力'),el('p',m.modes.map(k=>modes[k]).join('、')),el('h2','本次輸出'),el('p',posts[config.post]+' · '+modes[config.operation]+'。匯出的 JSON 可作為兩版引擎與 MCP 的共同輸入。加工模擬支援 C 型三軸平刀中心線路徑。其他機型能力與實機驗證目標收錄於 SDD。'));
}
// Orca-style option panel: category tabs, titled sections and label/value rows.
function options(content,post){
  const available=Object.entries(fields).filter(([,p])=>active(p)&&(post?p['x-group']==='NC 輸出':p['x-scope']!=='machine'));
  const groups=[...new Set(available.map(([,p])=>p['x-group']))];
  if(!groups.includes(group))group=groups[0];
  const head=el('div',undefined,'orca-head'),meta=el('div',undefined,'orca-meta'),tools=el('div',undefined,'row');
  meta.append(el('strong',machines[config.machine].name),el('span',posts[config.post]+' · '+modes[config.operation]));
  head.append(meta,tools);content.append(head);
  if(post){machineSettingsLink(tools);content.append(el('p',posts[config.post]+' · 已實作三軸直線 NC 草稿。'+'實機配對需校核控制器版本、啟用選件、OEM M 碼與回讀報告。','orca-note'));}
  else{const manage=el("button","管理機台設定檔");manage.onclick=()=>gotoPage(13);tools.append(manage);}
  const input=el('input');input.type='search';input.placeholder='搜尋行為或設定鍵';input.setAttribute('aria-label','搜尋加工行為');input.value=search;input.className='orca-search';
  const modified=Object.keys(config.options).filter(k=>available.some(([id])=>id===k)).length;
  const reset=el('button',modified?'全部重設為預設值':'目前皆為預設值');reset.disabled=!modified;
  reset.onclick=()=>{for(const [k] of available)delete config.options[k];note('已將此頁設定重設為預設值。');render();};
  tools.prepend(input);tools.append(reset);
  const tabs=el('div',undefined,'orca-tabs'),list=el('div',undefined,'orca-list');
  tabs.setAttribute('role','tablist');tabs.setAttribute('aria-label','選項分類');
  if(groups.length>1)content.append(tabs);
  content.append(list);
  const icons={切削方式:'▦',進退刀與連接:'↘',旋轉與姿態:'⟳',車銑切換:'◎',刀庫管理:'T',模擬與剩料:'▤','NC 輸出':'≡'};
  function paintTabs(){
    tabs.replaceChildren();
    for(const g of groups){
      const count=available.filter(([k,p])=>p['x-group']===g&&Object.hasOwn(config.options,k)).length;
      const b=el('button',undefined,'orca-tab');b.type='button';b.setAttribute('role','tab');
      b.setAttribute('aria-selected',String(!search&&g===group));
      b.append(el('span',icons[g]||'•','orca-tab-icon'),el('span',g));
      if(count)b.append(el('span',String(count),'orca-tab-count'));
      b.onclick=()=>{group=g;search='';input.value='';draw();};
      tabs.append(b);
    }
  }
  input.oninput=()=>{search=input.value;draw();};
  function row(section,k,p){
    const changed=Object.hasOwn(config.options,k);
    const line=el('div',undefined,'orca-row'+(changed?' modified':'')),name=el('span',undefined,'orca-name');
    const label=el('label',p.title);label.htmlFor=k;name.append(label,el('small',p.description));line.title=p.description;
    const ctl=el(p.enum?'select':'input');ctl.id=k;
    if(p.enum){
      const labels={...p['x-labels']};if(k==='cycle'&&config.post==='grbl')delete labels.native;
      choices(ctl,labels,value(k));
    }else{ctl.type='number';ctl.step='any';ctl.required=true;ctl.min=p.minimum;if(p.maximum!==undefined)ctl.max=p.maximum;ctl.value=value(k);}
    const wrap=el('span',undefined,'orca-input');wrap.append(ctl);
    if(p['x-unit'])wrap.append(el('span',p['x-unit'],'orca-unit'));
    const undo=el('button','↺','orca-reset');undo.type='button';undo.title='重設為預設值';undo.setAttribute('aria-label','重設為預設值 · '+p.title);undo.hidden=!changed;
    undo.onclick=()=>{delete config.options[k];note('已將「'+p.title+'」重設為預設值。');render();};
    ctl.onchange=()=>{if(!ctl.reportValidity()){ctl.value=value(k);return;}const v=p.enum?ctl.value:Number(ctl.value);if(v===p.default)delete config.options[k];else config.options[k]=v;
      for(const id of Object.keys(config.options))if(!active(fields[id]))delete config.options[id];
      note('已更新「'+p.title+'」，可匯出設定。');render();document.getElementById(k)?.focus();};
    const value_=el('span',undefined,'orca-value');value_.append(wrap,undo);
    line.append(name,value_);section.append(line);
  }
  function draw(){
    paintTabs();list.replaceChildren();
    const shown=search?groups:[group];
    for(const g of shown){
      const rows=available.filter(([k,p])=>p['x-group']===g&&(!search||(k+p.title+p.description+uiText(p.title)+uiText(p.description)).toLowerCase().includes(search.toLowerCase())));
      if(!rows.length)continue;
      const section=el('section',undefined,'orca-section');section.append(el('h3',g));list.append(section);
      if(!post&&!search)section.append(settingGuide(({切削方式:"allowance",進退刀與連接:"link",旋轉與姿態:"rotary",車銑切換:"turn",刀庫管理:"holder",模擬與剩料:"stock"})[g]||"allowance"));
      for(const [k,p] of rows)row(section,k,p);
    }
    if(!list.querySelector(".orca-row"))list.append(el('p','找不到符合的設定。'));
  }
  draw();
}
function records(content,kind){
  const tools=kind==='tools', rows=config[kind];
  if(tools){
    Object.assign(words,{bull:treeToolRoles.bull,v:treeToolRoles.v,form:treeToolRoles.form},
      Object.fromEntries(Object.keys(CAM_CUTTERS).map(k=>[k,cutterName({cutter_type:k})])));
    projectButton(content,"開啟專案刀庫與完整組件",()=>switchProjectStage("tools"));
  }
  content.append(el('p',tools?'登錄實際組件、刀位、補正號及剩餘壽命。相同刀具可用群組識別姊妹刀。':'每個動作綁定當前機台與控制器。請依機台廠文件登錄用途、允許狀態、完成信號及互斥群組。'));
  if(!tools)machineSettingsLink(content);
  if(!tools&&config.post==='grbl'){content.append(el('p','原版 GRBL 1.1 範本只使用內建命令集。'));return;}
  const add=el('button',tools?'新增刀具':'新增 M 碼','primary');add.onclick=()=>edit(kind,-1);content.append(add);
  if(!rows.length)content.append(el('p',tools?'此機台尚未登錄刀具。':'此配對尚未登錄機台專用 M 碼。'));
  rows.forEach((r,i)=>{const line=el('div',undefined,'item'),info=el('div'),actions=el('div',undefined,'row');
    info.append(el('strong',tools?'#'+r.slot+' · '+r.id:r.code+' · '+r.purpose),el('p',tools?words[r.type]+' · '+r.remaining_min+' min · 補正 '+r.offset:r.action+' · '+words[r.phase]+' · '+(r.signal||words[r.completion])));
    const modify=el('button','編輯'),remove=el('button','移除');modify.onclick=()=>edit(kind,i);remove.onclick=()=>{if(confirm(uiText('移除此項設定？'))){rows.splice(i,1);render();}};actions.append(modify,remove);line.append(info,actions);content.append(line);});
}
function edit(kind,index){
  editing={kind,index};const spec=S.properties[kind].items.properties,old=config[kind][index]||{},form=byId('fields');form.replaceChildren();byId('formerror').textContent='';
  byId('dialogtitle').textContent=(index<0?'新增':'編輯')+(kind==='tools'?'刀具':'機台 M 碼');
  for(const [k,p] of Object.entries(spec)){
    if(k==="assembly")continue;
    if(k==="holder_front_step"){
      editing.holderStep=holderStepEditor(form,old);
      continue;
    }
    const l=el('label',fieldNames[k]),ctl=el(p.enum?'select':'input');ctl.name=k;
    if(p.enum){
      let values=p.enum;if(k==='phase')values=values.filter(v=>isLathe(config.machine)?v!=='milling'&&(config.machine!=='xz'||!['c_indexed','c_interp'].includes(v)):!['turning','c_indexed','c_interp'].includes(v));
      if(k==='type'&&config.machine==='xz')values=values.filter(v=>!['live_axial','live_radial'].includes(v));
      if(k==='type'&&!isLathe(config.machine))values=values.filter(v=>!['turn_insert','grooving','thread_turn','live_axial','live_radial'].includes(v));
      choices(ctl,subset(words,values),old[k]??values[0]);
    }else{ctl.type=['integer','number'].includes(p.type)?'number':'text';if(ctl.type==='number'){ctl.step=p.type==='integer'?'1':'any';ctl.min=p.minimum??0;ctl.required=S.properties[kind].items.required.includes(k);if(p.maximum!==undefined)ctl.max=p.maximum;}if(p.minLength)ctl.required=true;if(p.pattern&&k!=='purpose'&&k!=='id')ctl.pattern=p.pattern;ctl.value=old[k]??p.default??'';}
    l.append(ctl);form.append(l);
  }
  byId('dialog').querySelector('.setting-guide')?.remove();
  form.before(settingGuide(kind==='tools'?'holder':'mcode'));
  byId('dialog').showModal();
}
byId('edit').onsubmit=e=>{e.preventDefault();const {kind,index}=editing,row={};
  for(const ctl of byId('fields').querySelectorAll('input[name],select[name]')){if(ctl.type==='number' && ctl.value==='')continue;row[ctl.name]=ctl.type==='number'?Number(ctl.value):ctl.value.trim();}
  editing.holderStep?.apply(row);
  if(kind==="tools"&&config.tools[index]?.assembly){
    if(config.tools[index].type!==row.type){byId('formerror').textContent="請在專案刀庫變更完整組件的刀型。";return;}
    row.assembly=config.tools[index].assembly;
    try{row.assembly=projectToolFromSetup(row);}catch(error){byId('formerror').textContent=error.message;return;}
  }
  const rows=[...config[kind]];rows[index<0?rows.length:index]=row;
  const error=problem({...config,[kind]:rows});if(error){byId('formerror').textContent=error;return;}
  config[kind]=rows;byId('dialog').close();note('項目已儲存在本次設定。');render();
};
byId('cancel').onclick=()=>byId('dialog').close();
for(const [field,node] of Object.entries(nodes))node.onchange=()=>changeContext(field,node.value);
byId('load').onclick=()=>byId('file').click();
let importSequence=0;
async function readWorkbenchCad(file,solid=0,asset,deflection=cadDeflection,displayOnly=false){
  let imported;
  if(/\.stl$/i.test(file.name))return stlCad(file,cadStlUnit);
  if(/\.(step|stp|igs|iges)$/i.test(file.name)){
    const bridge=document.querySelector('meta[name="axiscam-step"]');
    if(!bridge)throw Error('請以 START_UI.cmd（或 open-jcam serve） 啟動工作台，再直接開啟 STEP。離線 HTML 也能開啟 .cad.json。');
    if(!displayOnly)note('正在以 Open CASCADE 讀取 '+file.name+'…');
    if(!Number.isFinite(deflection)||deflection<.001||deflection>1000)throw Error("請填寫有效的曲面離散弦差。");
    const headers = {'X-AxisCAM-Key':bridge.content,'X-AxisCAM-Deflection':String(deflection),'X-AxisCAM-Solid':String(solid)};
    if (asset) headers['Content-Type'] = 'application/vnd.open-jcam.asset-sha256';
    if (displayOnly) headers['X-AxisCAM-Display'] = '1';
    const res=await streamFetch(/\.ig(es|s)$/i.test(file.name)?'/iges':'/step',{method:'POST',headers,body:asset ?? file},"讀取 CAD 曲面");
    imported=await res.json();if(!res.ok)throw Error(imported.error||'STEP 匯入失敗');imported.source=solid?file.name.replace(/\.[^.]+$/,"")+"-Solid"+solid+".step":file.name;
  }else imported=JSON.parse(await file.text());
  return imported;
}
async function importWorkbenchFile(file,projectOnly=false,placement,asset){const seq=++importSequence;try{
  if(projectOnly && !/\.json$/i.test(file.name))throw Error("請選擇 .part.json 工件專案檔。");
  const source=await readWorkbenchCad(file,0,asset);
  const imported=placement?placedCad(source,placement):source;
  if(seq!==importSequence)return;
  if(projectOnly && imported?.kind!=="part")throw Error("請選擇 .part.json 工件專案檔。");
  const isProject=Object.hasOwn(imported,'stock_mm');
  if(imported.kind==="lathe"){openLathe(imported,file.name);note('已開啟車床工作 '+file.name);return;}
  if(imported.kind==="machine_profile"){profileDraft=structuredClone(checkProfile(imported));page=13;render();note("請確認內容後儲存機台設定檔。");return;}
  if(imported.kind==='part'){
    if(projectOnly){
      imported.tool_library_name??=(imported.name+"刀庫").slice(0,100);
      imported.project_post??=imported.operations?.[0]?.job?.post??"linuxcnc";
    }
    await validateWorkpieceFile(imported);
    if(seq!==importSequence || !replaceWorkpiece(imported,projectOnly||!imported.operations.length?"cad":"operations"))return;
    note('已開啟 '+file.name);return;
  }
  if(['step_topology','iges_topology'].includes(imported.kind)){if(!CAM_VALIDATE_CAD(imported))throw Error('STEP 拓樸格式錯誤 '+CAM_VALIDATE_CAD.errors[0].instancePath);cadModel=imported;treeSelection=null;sceneMode=false;cadTwinMode=false;twinJumpOp=null;if(partDraft.tool_library_name&&!partDraft.cad){partDraft.cad=imported;partTicket++;}cadDeflection=imported.deflection_mm;cadRevision++;page=12;render();note('已載入 '+imported.source+'，請選工法及加工幾何。');return;}
  if(Object.hasOwn(imported,'method')){await nativeCall('plan',imported);if(seq!==importSequence)return;openMethod(imported.method,imported);return;}
  if(Object.hasOwn(imported,'surface')){
    await nativeCall('orient',imported);if(seq!==importSequence)return;openOrientation(imported,file.name);return;
  }
  if(imported.strategy==='ball_parallel'){
    await nativeCall('surface',imported);if(seq!==importSequence)return;
    const next={...config,machine:'xyz',operation:'mill',post:imported.post};
    activateContext(next);
    surfaceDraft=imported;surfaceLabel=file.name;page=8;render();note('已開啟 '+file.name);return;
  }
  if(Object.hasOwn(imported,'events')){
    await nativeCall('audit',imported);if(seq!==importSequence)return;
    const all=config.tools;
    // The audit file carries inventory references only. Preserve full tool dimensions from a matching setup.
    if(config.machine!==imported.machine)throw Error('請先匯入相同機型的完整設定，以還原刀具尺寸及機台 M 碼。');
    const same=(a,b,keys)=>keys.every(k=>a[k]===b[k]);
    if(imported.tools.some(t=>!all.some(r=>same(r,t,['id','type','slot','remaining_min'])))||imported.m_codes.some(m=>!config.m_codes.some(r=>same(r,m,['action','code','phase','completion','signal','mutex']))))throw Error('交接專案與目前刀具或 M 碼設定不同。');
    turnEvents=imported.events;page=7;render();note('已匯入 '+file.name);return;
  }
  if(Object.hasOwn(imported,'poses')){
    await nativeCall('solve',imported);if(seq!==importSequence)return;
    const next={...config,machine:imported.machine,operation:imported.operation,post:'linuxcnc'};
    activateContext(next);
    motionDrafts.set(motionKey(),imported);page=6;render();note('已匯入 '+file.name);return;
  }
  const setup=isProject?imported.setup:imported,error=problem(setup);if(error)throw Error(error);
  if(isProject){await nativeCall('plan',imported);if(seq!==importSequence)return;geometryDraft=structuredClone(imported);page=5;}
  remember();config=setup;if(!isProject)page=0;remember();group='';search='';render();note('已匯入 '+file.name);
}catch(err){if(seq===importSequence)note('匯入失敗。'+err.message,true);}}
byId('file').onchange=e=>{if(e.target.files[0])importWorkbenchFile(e.target.files[0]);e.target.value='';};
document.addEventListener('dragover',e=>{if(e.dataTransfer.types.includes('Files')){e.preventDefault();document.body.classList.add('step-drag');}});
document.addEventListener('drop',e=>{document.body.classList.remove('step-drag');if(!e.dataTransfer.files.length)return;e.preventDefault();const f=e.dataTransfer.files[0];if(e.dataTransfer.files.length!==1||!(/\.(step|stp|igs|iges|stl|cad\.json)$/i.test(f.name))){note('請一次拖入一個 STEP、IGES 或 STL 模型。',true);return;}importWorkbenchFile(f);});
document.addEventListener('dragleave',e=>{if(!e.relatedTarget)document.body.classList.remove('step-drag');});
document.addEventListener('dragend',()=>document.body.classList.remove('step-drag'));
byId('save').onclick=()=>{const error=problem(config);if(error){note(error,true);return;}
  const url=URL.createObjectURL(new Blob([JSON.stringify(config,null,2)],{type:'application/json'})),a=el('a');a.href=url;a.download=key(config).replaceAll('/','-')+'.setup.json';a.click();setTimeout(()=>URL.revokeObjectURL(url),1000);note('已匯出當前工序、刀庫及 M 碼設定。');};
async function startWorkbench() {
  // A drop can start before the library responds. Record the untouched project
  // now so the first CAD operation does not prompt to discard phantom edits.
  const seq=importSequence;
  savedProjectText=JSON.stringify(partDraft);
  try {await loadMachineLibrary();if(preferredMachine())config=machineSetup(preferredMachine());}
  catch(e){libraryError=e.message;note("機台庫讀取失敗："+e.message,true);}
  if(seq===importSequence){cadModel=partDraft.cad;page=12;}
  else if(cadModel)return; // Do not replace an active CAD editor during planning.
  render();
}
initializeUiLanguage();
void startRecovery();
startWorkbench();
