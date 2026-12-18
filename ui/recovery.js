// One recovery slot per machine mode. Saved files, revisions and planner caches
// never contain inspector state. A different tab must explicitly resolve a conflict.
const recoverySlots = new Map();
const recoveryBridge = document.querySelector('meta[name="axiscam-step"]')?.content;
const recoveryConflict = "另一個視窗已更新復原草稿。請先另存工件，再重新載入。";
const recoveryFailure = "無法儲存復原草稿，請先計算刀路並另存工件。";
const recoveryKey = mode => "open-jcam.recovery.v1."+mode;
const emergencyKey = mode => recoveryKey(mode)+".tab";
let recoveryReady = false, recoveryTimer;

async function recoveryRequest(request, closing=false) {
  if (recoveryBridge) {
    const body = JSON.stringify(request);
    const res = await fetch("/recovery", {method:"POST",headers:{"Content-Type":"application/json",
      "X-AxisCAM-Key":recoveryBridge},body,keepalive:closing && new Blob([body]).size<60000});
    if (!res.ok) throw Error(res.status===409 ? recoveryConflict : recoveryFailure);
    return res.json();
  }
  const load = mode => JSON.parse(localStorage.getItem(recoveryKey(mode)) || '{"generation":0}');
  if (request.action==="list") return {entries:Object.keys(workspaceModes).map(mode=>({mode,...load(mode)}))};
  const transact = () => {
    const {action,mode,generation,name,content}=request;
    const current=load(mode);
    if (current.generation!==generation) throw Error(recoveryConflict);
    if (action==="read") return current;
    const next={generation:generation+1,name,content};
    localStorage.setItem(recoveryKey(mode),JSON.stringify(next));
    return next;
  };
  if (!closing && navigator.locks) return navigator.locks.request(recoveryKey(request.mode),transact);
  return transact();
}
function workingProject(mode) {
  if (mode!==machineMode(partDraft.machine.model)) return modeProjects.get(mode);
  return {part:partDraft,selected:partSelected,selection:treeSelection,saved:savedProjectText,revision:lastProjectRevision};
}
function unsavedWork(work) {
  return !!work && (hasToolpathEdits(work.part) || work.saved===null || JSON.stringify(work.part)!==work.saved);
}
function encodeRecovery(work) {
  const {part,selected,selection,revision}=work;
  const pack=item=>({...item,errors:[...item.errors],raw:[...rawInputsFor(item)]});
  const edits=[];
  part.operations.forEach((op,i)=>{if(toolpathDirty.has(op))edits.push([i,pack(toolpathEdits.get(op))]);});
  return JSON.stringify({version:1,part,selected,selection,revision,edits,drafts:partToolpathDrafts(part).map(pack),
    profiles:pendingTurningProfiles(part)});
}
// A reload can interrupt an in-flight native request. Keep the newer work
// separately in this tab, without bypassing the persisted slot's generation.
function preserveTabDraft(mode,slot,work) {
  try {
    if(slot.tabDraft)return;
    if(work && slot.dirty)sessionStorage.setItem(emergencyKey(mode),encodeRecovery(work));
    else sessionStorage.removeItem(emergencyKey(mode));
  } catch { slot.problem=recoveryFailure; }
}
async function restoreRecovery(mode,slot,tab=false) {
  const ticket=partTicket;
  const content=tab?slot.tabDraft:(await recoveryRequest({action:"read",mode,generation:slot.generation})).content;
  if(ticket!==partTicket || !(tab?slot.tabDraft:slot.pending))return;
  const {version,part,selected,selection,revision,edits,drafts,profiles}=JSON.parse(content);
  checkWorkpieceFile(part);
  const invalid=()=>{throw Error("復原草稿格式不符。");};
  if(version!==1 || machineMode(part.machine.model)!==mode || !Array.isArray(edits) || !Array.isArray(drafts))invalid();
  function unpack({errors,raw,...item}) {
    if(!item.manual && !treeMethodSpec(item.job?.method))invalid();
    item.errors=new Map(errors);
    methodRawInputs.set(item,new Map(raw));
    return item;
  }
  for (const [index,edit] of edits) {
    const op=part.operations[index];
    if(!op)invalid();
    const item=unpack(edit);
    // Older recovery slots predate inline links. Null is an explicit reset.
    if(item.links===undefined)item.links=structuredClone(op.links??null);
    if(item.regionLimit===undefined)item.regionLimit=structuredClone(op.machining_region??null);
    if(item.cornerSlowdown===undefined)item.cornerSlowdown=structuredClone(op.corner_slowdown??null);
    toolpathEdits.set(op,item);
    toolpathDirty.add(op);
  }
  const items=drafts.map(unpack);
  for(const d of items){
    if(!Number.isSafeInteger(d.uid)||d.uid<1)invalid();
    toolpathSerial=Math.max(toolpathSerial,d.uid);
  }
  toolpathDrafts.set(part,items);
  restoreTurningProfiles(part,profiles);
  if(!replaceWorkpiece(part,"cad",revision,false))return;
  if(tab){
    slot.tabDraft=null;
    if(!slot.pending)slot.last=null;
  }else{
    slot.pending=null;
    slot.last=content;
  }
  partSelected=Math.max(0,Math.min(selected,part.operations.length-1));
  treeSelection=selection;
  render();
  note("已載入復原草稿，請重新驗證並儲存工件。");
}
function showRecovery() {
  const host=document.querySelector(".project-recovery");
  if(!host)return;
  host.replaceChildren();
  for (const [mode,slot] of recoverySlots) {
    const b=document.querySelector('.machine-modes [data-mode="'+mode+'"]');
    if(!b)continue;
    const work=workingProject(mode);
    const dirty=Boolean(slot.dirty || (work && hasToolpathEdits(work.part)));
    b.toggleAttribute("data-unsaved",dirty);
    b.title=dirty?uiText("尚未儲存"):"";
    if(dirty)b.setAttribute("aria-description",b.title);else b.removeAttribute("aria-description");
    if(slot.problem && dirty)host.append(el("span",slot.problem,"error"));
    if(slot.tabDraft){
      const tab=projectButton(host,"",()=>restoreRecovery(mode,slot,true));
      tab.append(el("span","復原分頁暫存"),uiVerbatim(el("span"," · "+slot.tabName)));
      projectButton(host,"清除分頁暫存",()=>{
        if(!confirm(uiText("確定捨棄「{name}」的復原草稿？",{name:slot.tabName})))return;
        sessionStorage.removeItem(emergencyKey(mode));slot.tabDraft=null;scheduleRecovery();
      });
    }
    if(!slot.pending)continue;
    if(dirty)host.append(el("span",slot.tabDraft?"舊草稿與分頁暫存都還在。請先另存目前工件。":"舊草稿尚未處理，新修改僅暫存在此分頁。","error"));
    const restore=projectButton(host,"",()=>restoreRecovery(mode,slot));
    restore.append(el("span","復原草稿"),uiVerbatim(el("span"," · "+slot.pending)));
    projectButton(host,"捨棄復原草稿",async()=>{
      if(!slot.pending || !confirm(uiText("確定捨棄「{name}」的復原草稿？",{name:slot.pending})))return;
      const reply=await recoveryRequest({action:"clear",mode,generation:slot.generation});
      slot.pending=null;slot.generation=reply.generation;
      scheduleRecovery();
    });
  }
}
async function flushRecovery(mode,closing=false) {
  const slot=recoverySlots.get(mode), work=workingProject(mode);
  if(!slot || !work)return;
  slot.dirty=unsavedWork(work);
  if(slot.busy){
    slot.again=true;
    if(closing){slot.closing=true;preserveTabDraft(mode,slot,work);}
    return;
  }
  if(slot.pending || slot.problem===recoveryConflict || slot.offline){
    preserveTabDraft(mode,slot,work);
    showRecovery();return;
  }
  slot.busy=true;
  try {
    const content=slot.dirty?encodeRecovery(work):null;
    if(content===slot.last){
      if(!slot.tabDraft && !slot.again)preserveTabDraft(mode,slot,null);
      return;
    }
    if(closing && recoveryBridge)preserveTabDraft(mode,slot,work);
    const update=content?{action:"write",content,name:work.part.name}:{action:"clear"};
    const reply=await recoveryRequest({...update,mode,generation:slot.generation},closing);
    slot.generation=reply.generation;slot.last=content;slot.problem=null;
    if(!slot.again)preserveTabDraft(mode,slot,null);
  } catch(e) {
    slot.problem=e.message===recoveryConflict ? recoveryConflict : recoveryFailure;
    preserveTabDraft(mode,slot,work);
  } finally {
    slot.busy=false;
    if(slot.again){slot.again=false;void flushRecovery(mode,closing||slot.closing);}
    slot.closing=false;
    showRecovery();
  }
}
function scheduleRecovery() {
  if(!recoveryReady)return;
  clearTimeout(recoveryTimer);
  const mode=machineMode(partDraft.machine.model);
  recoveryTimer=setTimeout(()=>flushRecovery(mode),350);
  showRecovery();
}
async function startRecovery() {
  let entries=[],offline=false;
  try {({entries}=await recoveryRequest({action:"list"}));}
  catch {offline=true;}
  for(const mode of Object.keys(workspaceModes)) {
    const entry=entries.find(e=>e.mode===mode);
    let tabDraft,tabName;
    try{
      tabDraft=sessionStorage.getItem(emergencyKey(mode));
      if(tabDraft)tabName=JSON.parse(tabDraft).part.name;
    }catch{tabDraft=null;}
    recoverySlots.set(mode,{generation:entry?.generation??0,pending:entry?.name,last:null,offline,tabDraft,tabName,
      problem:offline?recoveryFailure:null});
  }
  recoveryReady=true;
  scheduleRecovery();
  document.addEventListener("input",e=>{
    if((page===11 || page===12) && e.target.type!=="range")scheduleRecovery();
  });
  window.addEventListener("beforeunload",e=>{
    const dirty=Object.keys(workspaceModes).filter(mode=>unsavedWork(workingProject(mode)));
    if(!dirty.length)return;
    for(const mode of dirty)void flushRecovery(mode,true);
    e.preventDefault();e.returnValue=true;
  });
  window.addEventListener("pagehide",()=>{
    for(const mode of Object.keys(workspaceModes))void flushRecovery(mode,true);
  });
}
