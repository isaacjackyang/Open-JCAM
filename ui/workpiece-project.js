// A workpiece owns its machine and magazine snapshots throughout the CAM flow.
let projectStage="operations";
function projectPost(part){return part.operations[0]?.job.post ?? part.project_post ?? "linuxcnc";}
function checkToolLibrary(tools){
  if(!CAM_VALIDATE_TOOLS(tools))throw Error("刀庫格式錯誤 "+CAM_VALIDATE_TOOLS.errors[0].instancePath);
  const ids=new Set(),slots=new Set();
  for(const t of tools){
    if(ids.has(t.id))throw Error("刀庫內有重複的刀具 ID。");
    ids.add(t.id);
    for(let i=0;i<(t.occupied_slots??1);i++){
      if(slots.has(t.slot+i))throw Error("刀庫內有重疊的刀位。");
      slots.add(t.slot+i);
    }
    const error=holderStepError(t);if(error)throw Error(t.id+" · "+error);
    if(t.flute_mm>t.stickout_mm)throw Error("請檢查刀具 "+t.id+" 的刃長及伸出量。");
    checkCuttingSections(t);
    checkCutterProfile(t);
    checkLibraryTool(t);
  }
}
function checkWorkpieceFile(part){
  if(!CAM_VALIDATE_PART(part))throw Error("工件專案格式錯誤 "+CAM_VALIDATE_PART.errors[0].instancePath);
  checkToolLibrary(part.tools);
}
async function validateWorkpieceFile(part){
  if(part.scene_objects?.length || cadRebindPending(part))checkWorkpieceFile(part);
  else await validateWorkpiece(part);
}
async function validateWorkpiece(part){
  if(part.operations?.length){await nativeCall("plan",part);return;}
  if(!CAM_VALIDATE_PART(part))throw Error("工件專案格式錯誤 "+CAM_VALIDATE_PART.errors[0].instancePath);
  checkToolLibrary(part.tools);
  if(part.machine.magazine_capacity && part.tools.some(t=>t.slot+(t.occupied_slots??1)-1>part.machine.magazine_capacity))
    throw Error("所選刀庫的刀位超出這台機台的容量。");
  if(new Set(part.setups.map(s=>s.id)).size!==part.setups.length)throw Error("裝夾識別碼必須唯一。");
}
function toolLibraryExport(parent,part){
  const group=el("div",undefined,"row"),label=el("label","匯出刀庫名稱"),name=el("input");
  name.maxLength=100;name.required=true;name.value=part.tool_library_name||(part.name+"刀庫").slice(0,100);
  label.append(name);group.append(label);parent.append(group);
  projectButton(group,"匯出專案刀庫",()=>{
    if(!name.value.trim()||!name.reportValidity())throw Error("請輸入刀庫名稱。");
    checkToolLibrary(part.tools);exportToolLibrary(part,name.value.trim());
  });
}
function exportToolLibrary(part,name){
  downloadText(name+".tools.json",JSON.stringify({kind:"tool_library",version:1,name,tools:part.tools},null,2),"application/json");
}
function projectButton(parent,label,fn){
  const b=el("button",label);b.type="button";parent.append(b);
  b.onclick=async()=>{try{await fn();}catch(e){note(e.message,true);}};return b;
}
// Stages of the header workflow: setup, tools, cad (operations in the viewport), simulation
// (the twin in the same viewport) and nc. "operations" is the operation list and "stock" the
// per-cut material check; both open from inside a stage.
function switchProjectStage(stage){
  if(!applyPendingStock())return;
  // The simulation stage opens with its results in the properties column.
  // A workflow stage leaves the scene editor, which is a mode inside the operations stage.
  sceneMode = false; sceneSelection = null;
  if (stage === "simulation") { stage = "cad"; cadTwinMode = true; treeSelection = null; }
  else if (stage === "cad") cadTwinMode = false;
  if(stage==="cad" && partDraft.tool_library_name && cadModel!==partDraft.cad){
    cadModel=partDraft.cad??null;if(cadModel)cadDeflection=cadModel.deflection_mm;cadRevision++;
  }
  projectStage=stage;page=stage==="cad"?12:11;render();
}
const workspaceModes = {
  mill: {label:"A 銑床 3–5 軸", architecture:"xyz", name:"銑削工件"},
  lathe: {label:"B 車床", architecture:"xz", name:"車削工件"},
  combined: {label:"C 車銑複合", architecture:"xyzc", name:"車銑複合工件"},
};
function machineMode(model){
  return model==="xz"?"lathe":isLathe(model)?"combined":"mill";
}
const modeProjects=new Map();
function parkWorkpiece(){
  recordProjectHistory();
  void flushRecovery(machineMode(partDraft.machine.model));
  modeProjects.set(machineMode(partDraft.machine.model),{part:partDraft,selected:partSelected,selection:treeSelection,cad:cadModel,
    history:{...projectHistory},saved:savedProjectText,revision:lastProjectRevision});
}
function virtualProfile(arch){
  const profile=newProfile(arch);
  profile.name=machines[arch].name+"（虛擬）";
  profile.post="linuxcnc";
  if(arch==="sim_ac")profile.machine.tcp=tcpProfiles.linuxcnc;
  return profile;
}
function standardLibrary(model){
  if(model==="xz")return {name:"車削刀塔",tools:CAM_SLEEVE.tools.filter(t=>t.role==="turn")};
  if(isLathe(model))return {name:"XYZC 車銑刀塔",tools:CAM_SLEEVE.tools};
  return {name:"標準銑削刀庫",tools:CAM_PART.tools};
}
function emptyWorkpiece(name,profile,lib,virtual){
  const lathe=isLathe(profile.machine.model);
  const part={kind:"part",version:1,name,machine:{},setups:[structuredClone((lathe?CAM_SLEEVE:CAM_PART).setups[0])],
    tools:structuredClone(lib.tools),tool_library_name:lib.name,operations:[]};
  assignMachine(part,profile);
  if(lathe){
    part.machine.turn_blank=structuredClone(CAM_SLEEVE.machine.turn_blank);
    if(virtual){
      part.machine.turn_blank.grip_mm=8;
      virtualLatheBodies(part,true);
    }
  }else{part.material_id="6061-T6";part.speed_level=profile.options.speed_level??"normal";}
  return part;
}
// Each mode retains its own project, unsaved toolpath drafts and undo stack.
async function switchMachineMode(mode){
  if(!applyPendingStock())return;
  const active=machineMode(partDraft.machine.model),ticket=partTicket;
  if(mode===active)return;
  const previous=modeProjects.get(mode);
  let next=previous?.part;
  if(!next){
    const spec=workspaceModes[mode],profile=virtualProfile(spec.architecture);
    next=emptyWorkpiece(uiText(spec.name),profile,standardLibrary(profile.machine.model),true);
    await validateWorkpiece(next);
    if(ticket!==partTicket)return;
  }
  parkWorkpiece();
  modeProjects.delete(mode);
  importSequence++;
  resetProjectHistory();
  if(previous)Object.assign(projectHistory,previous.history);
  lastProjectRevision=previous?.revision??{id:"",number:0};
  savedProjectText=previous?previous.saved:JSON.stringify(next);
  treeSelection=previous?.selection??null;
  cadTwinMode=false;twinJumpOp=null;
  openPart(next,previous?.selected??0,"cad",false,previous?.cad);
  note("");
}
function projectToolbar(host){
  const p=partDraft,head=el("section",undefined,"project-head"),row=el("div",undefined,"project-head-row"),actions=el("div",undefined,"row");
  const info=el("div");info.append(uiVerbatim(el("h2",p.name)),uiBind(el("p"),"{machine} · {post} · {library} · {tools} 把刀 · {operations} 道工序",()=>({
    machine:p.machine_profile_name||p.machine.model.toUpperCase(),post:p.dual_channels?uiText("雙通道虛擬程式"):uiText(posts[projectPost(p)]),
    library:p.tool_library_name||uiText("專案內刀庫"),tools:p.tools.length,operations:p.operations.length
  })));
  const modes=el("nav",undefined,"machine-modes");
  modes.setAttribute("aria-label","工作臺模式");
  for(const [key,spec] of Object.entries(workspaceModes)){
    const b=projectButton(modes,spec.label,()=>switchMachineMode(key));
    b.dataset.mode=key;
    b.setAttribute("aria-pressed",String(key===machineMode(p.machine.model)));
  }
  row.append(modes,info,actions);head.append(row);host.append(head);
  projectHistoryButtons(actions);
  if(!isLathe(p.machine.model))projectButton(actions,"整件加工規劃",()=>factoryPlanner(p)).dataset.factory="open";
  projectButton(actions,"機台監看",()=>factoryMonitorDialog()).dataset.factory="monitor";
  projectButton(actions,"全廠看板",()=>factoryFleetDialog()).dataset.factory="fleet";
  projectButton(actions,"生產排程",()=>factoryScheduleDialog()).dataset.factory="schedule";
  projectButton(actions,"工廠營運",()=>factoryBusinessDialog()).dataset.factory="business";
  factoryScheduleWatch();
  projectButton(actions,"製造中心",()=>productionCenter(p)).dataset.production="open";
  projectButton(actions,"新增工件專案",()=>newProjectDialog(host,isLathe(p.machine.model)?p.machine.model:
    preferredMill()?undefined:p.machine_profile_architecture ?? "xyz"));
  const file=el("input");file.type="file";file.hidden=true;file.accept=".part.json,.json";file.setAttribute("aria-label","工件專案檔");
  file.onchange=()=>{if(file.files[0])importWorkbenchFile(file.files[0],true);file.value="";};
  actions.append(file);projectButton(actions,"開啟工件專案",()=>file.click());
  const bridge = document.querySelector('meta[name="axiscam-step"]');
  if (bridge) projectButton(actions, "本機工件修訂", () => applyPendingStock() && projectRevisionDialog(host, bridge.content));
  projectButton(actions,"儲存工件專案",async()=>{
    if(!applyPendingStock())return;
    const rev=partTicket;await validateWorkpieceFile(p);if(rev===partTicket)saveWorkpieceFile(p);
  });
  const pending=el("div",undefined,"pending-toolpaths");
  pending.setAttribute("role","status");head.append(pending);
  const recovery=el("div",undefined,"project-recovery");
  recovery.setAttribute("role","status");head.append(recovery);
  updatePendingToolpaths();
}

function hasPendingToolpaths(part) {
  return hasToolpathEdits(part) || cadRebindPending(part);
}
function updatePendingToolpaths() {
  scheduleRecovery();
  document.querySelector(".cam-tree .tree-filter")?.dispatchEvent(new Event("refresh"));
  const host=document.querySelector(".pending-toolpaths"), part=partDraft;
  if(!host)return;
  host.replaceChildren();
  host.hidden=!hasPendingToolpaths(part);
  if(host.hidden)return;
  const outputs=["nc","simulation"].includes(currentStage()) || projectStage==="operations";
  host.append(el("span",outputs?"僅顯示已套用工序，暫停 NC 匯出。":"儲存與模擬僅含已套用工序。"));
  const edits=[];
  const link=(selection,id,status)=>{
    const b=projectButton(host,"",()=>{treeSelection=selection;switchProjectStage("cad");});
    b.append(uiVerbatim(el("span",id)),el("span"," · "+status));
  };
  part.operations.forEach((op,index)=>{
    const [state,label]=treeStatus(part,op);
    if(state==="ok")return;
    const item=toolpathEdits.get(op), was=op.job.parameters?.safe, now=item?.job.parameters?.safe;
    let status=label;
    if(state==="edited"){
      edits.push({kind:"op",index,op,item});
      if(Number.isFinite(was)&&Number.isFinite(now)&&was!==now)status+=" · "+uiText("淨空距離 {old} → {value} mm",{old:was,value:now});
    }
    link({kind:"op",index},op.id,status);
  });
  for(const item of partToolpathDrafts(part))link({kind:"draft",uid:item.uid},item.id,"未計算");
  if(partToolpathDrafts(part).length>1)projectButton(host,"批次試算草稿",()=>batchDraftDialog(part));
  pendingTurningLinks(host,part);
  if(cadStockStale(part))projectButton(host,"須更新毛坯參照",()=>switchProjectStage("setup"));
  if(outputs && edits.length && !cadRebindPending(part) && edits.every(e=>!e.item.errors.size&&!e.item.manual)){
    const run=projectButton(host,"重算受影響工序",async()=>{
      run.disabled=true;
      try{await computeToolpath(edits[0],partTicket,null,()=>run.isConnected,edits);}
      finally{run.disabled=false;}
    });
  }
}

let lastProjectRevision = {id: "", number: 0};
// Saving a local file also changes savedProjectText. It cannot change which
// bytes were accepted by the revision store. Keep that snapshot in memory only.
const revisionSnapshots = new WeakMap();
function matchingProjectRevision(part) {
  const rev=lastProjectRevision;
  if(rev.number && revisionSnapshots.get(rev)===JSON.stringify(part))return {...rev};
}
function projectRevisionDialog(host, key) {
  const dialog = el("dialog"), title = el("h2", "本機工件修訂");
  const id = el("input"), revision = el("input"), status = el("p"), actions = el("div", undefined, "row");
  dialog.setAttribute("aria-label", "本機工件修訂");
  status.setAttribute("role", "status");
  id.value = lastProjectRevision.id;
  id.pattern = "[a-z0-9_\\x2d]{1,64}";
  id.required = true;
  revision.type = "number"; revision.min = 0; revision.max = 2147483647; revision.step = 1;
  revision.value = lastProjectRevision.number;
  revision.required = true;
  const label = (text, input) => { const node = el("label", text); node.append(input); return node; };
  dialog.append(title, el("p", "工件 ID 使用小寫英數、連字號或底線。新工件的基準修訂填 0。", "editor-hint"),
    label("工件 ID", id), label("修訂號碼", revision), status, actions);
  host.append(dialog);
  if(hasPendingToolpaths(partDraft))dialog.insertBefore(el("p","儲存與模擬僅含已套用工序。","editor-hint"),actions);
  dialog.addEventListener("close", () => dialog.remove());

  async function run(mode) {
    if (!id.reportValidity() || (mode !== "latest" && !revision.reportValidity())) return;
    const request = {project_id: id.value}, ticket = partTicket;
    const project = partDraft;
    if (mode === "save") {
      checkWorkpieceFile(project);
      request.expected_revision = revision.valueAsNumber;
      request.project = project;
    } else if (mode === "historical") request.revision_number = revision.valueAsNumber;

    const controls = [id, revision, ...actions.querySelectorAll("button")];
    controls.forEach(button => { button.disabled = true; });
    try {
      const response = await fetch("/project-revision", {
        method: "POST",
        headers: {"Content-Type": "application/json", "X-AxisCAM-Key": key},
        body: JSON.stringify(request),
      });
      const saved = await response.json();
      if (!response.ok) {
        if (response.status === 409) throw Error(uiText("基準修訂已過期，請先開啟最新修訂。"));
        throw Error(saved.error);
      }
      if (!dialog.isConnected || ticket !== partTicket) return;
      if (mode !== "save") {
        checkWorkpieceFile(saved.project);
        replaceWorkpiece(saved.project, "cad", {id: saved.project_id, number: saved.revision});
      } else {
        lastProjectRevision = {id: saved.project_id, number: saved.revision};
        savedProjectText = JSON.stringify(project);
        revisionSnapshots.set(lastProjectRevision,savedProjectText);
        document.querySelector(".inspection-card")?.dispatchEvent(new Event("revision"));
        scheduleRecovery();
        revision.value = saved.revision;
        status.textContent = uiText("已儲存工件修訂 {revision}", {revision: saved.revision});
      }
    } catch (error) {
      status.textContent = error.message;
    } finally {
      controls.forEach(button => { button.disabled = false; });
    }
  }
  projectButton(actions, "開啟最新修訂", () => run("latest"));
  projectButton(actions, "開啟指定修訂", () => run("historical"));
  projectButton(actions, "儲存為新修訂", () => run("save"));
  projectButton(actions, "關閉", () => dialog.close());
  dialog.showModal();
}

let savedProjectText="";
function hasToolpathEdits(part){
  return partToolpathDrafts(part).length > 0 || part.operations.some(op=>toolpathDirty.has(op)) || pendingTurningProfiles(part).length>0;
}
function canReplaceProject(){
  return (!hasToolpathEdits(partDraft) && JSON.stringify(partDraft)===savedProjectText) || confirm(uiText("目前工件有尚未儲存的修改。繼續切換工件？"));
}
// A replacement has its own revision history, even if its name and CAD match.
function replaceWorkpiece(part,stage,revision={id:"",number:0},saved=true,selection=null){
  const target=machineMode(part.machine.model),changing=target!==machineMode(partDraft.machine.model);
  if(changing){
    const old=modeProjects.get(target);
    if(old && (hasToolpathEdits(old.part)||JSON.stringify(old.part)!==old.saved) &&
      !confirm(uiText("「{name}」有未儲存的修改，仍要取代這個工件？",{name:old.part.name})))return false;
    parkWorkpiece();
    modeProjects.delete(target);
  }else if(!canReplaceProject())return false;
  importSequence++;
  resetProjectHistory();lastProjectRevision=revision;
  // Creating the first operation from loose CAD replaces the active example.
  // Undo restores that workpiece, while ordinary file loads start a clean history.
  if (!changing && selection?.kind==="op") projectHistory.current=projectHistoryEntry(partDraft);
  treeSelection=selection;
  cadTwinMode=false;
  twinJumpOp=null;
  savedProjectText=saved ? JSON.stringify(part) : null;
  if(saved && revision.number)revisionSnapshots.set(revision,savedProjectText);
  openPart(part,0,stage,false);
  return true;
}
function saveWorkpieceFile(part){
  savedProjectText=JSON.stringify(part);
  downloadText(part.name+".part.json",JSON.stringify(part,null,2),"application/json");
  scheduleRecovery();
  note(hasToolpathEdits(part)?"專案檔僅包含已套用的工序。請計算草稿或修改後的刀路，再重新儲存。":"已匯出工件專案。");
}
function newProjectDialog(host,architecture){
  const dialog=el("dialog"),form=el("form"),grid=el("div",undefined,"grid"),status=el("p",undefined,"error"),actions=el("div",undefined,"row");
  dialog.setAttribute("aria-label","建立工件專案");status.setAttribute("role","alert");
  form.append(el("h2","建立工件專案"),grid,status,actions);dialog.append(form);host.append(dialog);
  function field(text,input){const l=el("label",text);l.append(input);grid.append(l);return input;}
  const name=field("工件專案名稱",el("input"));name.required=true;name.maxLength=100;
  const machine=field("專案機台",el("select")),sets=field("專案刀庫",el("select"));
  const profiles=new Map(machineLibrary.profiles.map(p=>["saved-"+p.id,p]));
  for(const arch of Object.keys(machineTemplates)){
    profiles.set("virtual-"+arch,virtualProfile(arch));
  }
  choices(machine,Object.fromEntries([...profiles].map(([k,p])=>[k,p.name])),architecture?"virtual-"+architecture:preferredMachine()?"saved-"+preferredMachine().id:"virtual-xyz");
  for(const opt of machine.options)if(opt.value.startsWith("saved-"))uiVerbatim(opt);
  const libraries=new Map([
    ["mill",standardLibrary("xyz")],
    ["xz",standardLibrary("xz")],
    ["turn",standardLibrary("xyzc")],
    ["millTypes",{name:uiText("銑削刀型範例（虛擬）"),tools:CAM_MILL_LIBRARY.tools}],
    ["turnTypes",{name:uiText("車銑刀型範例（虛擬）"),tools:CAM_TURN_LIBRARY.tools}],
    ["current",{name:partDraft.tool_library_name||partDraft.name+"刀庫",tools:partDraft.tools}]
  ]);
  function listSets(prefer){
    choices(sets,Object.fromEntries([...libraries].map(([k,l])=>[k,(k==="current"?"目前零件 · ":"")+l.name+"（"+l.tools.length+" 把）"])),prefer);
    for(const opt of sets.options){
      const k=opt.value, lib=libraries.get(k);
      uiBind(opt,k==="current"?"目前零件 · {name}（{count} 把）":"{name}（{count} 把）",()=>({
        name:["mill","turn","xz"].includes(k)?uiText(lib.name):lib.name,count:lib.tools.length
      }));
    }
  }
  const defaultSet=()=>profiles.get(machine.value).machine.model==="xz"?"xz":isLathe(profiles.get(machine.value).machine.model)?"turn":"mill";
  listSets(defaultSet());machine.onchange=()=>listSets(defaultSet());
  const file=field("匯入刀庫設定檔",el("input"));file.type="file";file.accept=".json";
  let fileRevision=0;
  file.onchange=async()=>{
    const rev=++fileRevision;libraries.delete("imported");listSets(defaultSet());status.textContent="";
    const f=file.files[0];if(!f){create.disabled=false;return;}
    create.disabled=true;
    try{
    const lib=JSON.parse(await f.text());if(rev!==fileRevision)return;
    if(lib.kind!=="tool_library"||lib.version!==1||typeof lib.name!=="string"||!lib.name.trim()||lib.name.length>100)throw Error("請選擇有名稱的 .tools.json 刀庫設定檔。");
    checkToolLibrary(lib.tools);libraries.set("imported",lib);listSets("imported");status.textContent="";
  }catch(e){if(rev===fileRevision)status.textContent=e.message;}
    finally{if(rev===fileRevision)create.disabled=false;}
  };
  const geometry=field("工件幾何來源",el("select"));
  choices(geometry,{empty:"稍後載入模型或使用虛擬毛坯",...(cadModel?{model:"使用畫面中的 "+cadModel.source}:{})},"empty");
  const cancel=projectButton(actions,"取消",()=>dialog.close()),create=el("button","建立並切換工件","primary");create.type="submit";actions.append(create);
  form.onsubmit=async e=>{
    e.preventDefault();create.disabled=true;
    try{
      if(!name.value.trim())throw Error("請輸入工件名稱。");
      const profile=profiles.get(machine.value),lib=libraries.get(sets.value);
      checkToolLibrary(lib.tools);
      const lathe=isLathe(profile.machine.model);
      if(!lib.tools.some(t=>profile.machine.model==="xz"?t.role==="turn":lathe?["turn","live_axial","live_radial"].includes(t.role):!["turn","live_axial","live_radial"].includes(t.role)))
        throw Error("這組刀庫沒有適合所選機台的刀具。");
      const part=emptyWorkpiece(name.value.trim(),profile,lib,machine.value.startsWith("virtual-"));
      if(geometry.value==="model")part.cad=structuredClone(cadModel);
      await validateWorkpiece(part);
      if(!dialog.open||!replaceWorkpiece(part,"cad"))return;
      note("已建立工件專案「"+part.name+"」。");
    }catch(e){status.textContent=e.message;}finally{create.disabled=false;}
  };
  dialog.onclose=()=>dialog.remove();dialog.showModal();name.focus();
}
