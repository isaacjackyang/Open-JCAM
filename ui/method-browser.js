// Select a method for the current machine before creating or changing a toolpath.

// Search both catalog languages, even when the active UI is in the other one.
function browseMethods(part,cad,picks,change) {
  const base=partDraft, ticket=partTicket, revision=cadRevision;
  const allowed=new Set(treeMethodChoices(part).map(([k])=>k));
  const desktop=!!document.querySelector('meta[name="axiscam-step"]');
  const favoriteKey="open-jcam.favorite-methods.v1";
  let favorites=new Set();
  try {
    const list=JSON.parse(localStorage.getItem(favoriteKey));
    if(Array.isArray(list))favorites=new Set(list);
  } catch { /* A sandboxed page can still use the catalog. */ }
  const queue=[];
  const clean=s=>s.normalize("NFKC").toLowerCase().replace(/[\s_-]+/g,"");
  const bilingual=text=>[text,UI_MESSAGES.en?.[text] ?? ""];
  const sources={faces:"模型面",edge:"單一邊線",boundary_edges:"輪廓邊線",hole_edges:"圓孔邊線"};
  const data=Object.entries(CAM_METHODS.methods).map(([key,spec])=>{
    const family=CAM_METHODS.families[spec.family-1],role=treeToolRoles[spec.tool_role] ?? spec.tool_role;
    const words=[key,...bilingual(spec.label),...bilingual(family),...bilingual(role)];
    const unavailable=!allowed.has(key) ? uiText("目前機型不支援此工法。") :
      key==="native_ball_uv" && !canPrepareNativeFace(cad) ? uiText("請從本機工作台開啟原始 STEP 或 IGES，才能準備原生面刀路。") :
      key==="mesh_adaptive" && !desktop ? uiText("三角網格三維自適應開粗需在桌面工作台計算，請用 START_UI.cmd 或 open-jcam serve 開啟。") : "";
    return {key,spec,family,role,words:words.map(clean),unavailable,tools:methodToolsFor(part,key,picks),
      reuse:methodCanReuse(cad,key,picks)};
  });
  let current=change?.key ?? picks?.method ?? treeDefaultMethod(part,cad);
  const dialog=el("dialog",undefined,"method-browser");
  const title=change ? "切換加工工法" : "選工法新增";
  dialog.setAttribute("aria-label",title);
  const head=el("header"), bar=el("div",undefined,"method-bar"), body=el("div",undefined,"method-body");
  const filters=el("div",undefined,"method-filters"), footer=el("footer");
  const search=el("input",undefined,"method-search"), family=el("select"), show=el("select");
  const list=el("div",undefined,"method-list"), detail=el("section",undefined,"method-detail");
  const status=el("div",undefined,"method-message"), tally=el("span",undefined,"method-count");
  const queueBox=el("div",undefined,"method-queue");
  head.append(el("h2",title),uiVerbatim(el("span",part.name+" · "+part.machine.model.toUpperCase())));
  projectButton(head,"取消",()=>dialog.close());
  search.type="search";
  search.placeholder=uiText("搜尋名稱、刀型或工法代碼");
  search.setAttribute("aria-label","搜尋工法");
  family.setAttribute("aria-label","工法分類");
  show.setAttribute("aria-label","工法條件");
  choices(family,{"all":"全部分類"},"all");
  CAM_METHODS.families.forEach((label,i)=>{const opt=el("option",label);opt.value=i+1;family.append(opt);});
  choices(show,{machine:"目前機型",tools:"刀庫有相容刀具",picked:"能沿用所選幾何",star:"常用工法",all:"含其他機型"},"machine");
  tally.setAttribute("role","status");
  filters.append(search,family,show);
  list.setAttribute("role","listbox");list.setAttribute("aria-label","工法搜尋結果");
  list.tabIndex=0;
  detail.setAttribute("aria-live","polite");
  bar.append(tally);
  const clear=projectButton(bar,"清除篩選",()=>{search.value="";family.value="all";show.value="machine";refresh();search.focus();});
  clear.className="link-button";
  status.setAttribute("role","alert");
  body.append(list,detail);
  footer.append(status);
  const stage=projectButton(footer,"加入清單",()=>{queue.push(readChoice());renderQueue();});
  stage.hidden=!!change;
  const submit=projectButton(footer,change?"切換工法":"建立草稿",commit);
  submit.className="primary";
  dialog.append(head,filters,bar,body,queueBox,footer);
  document.body.append(dialog);
  let filtered=[],active=null,readChoice;
  function renderQueue(){
    queueBox.replaceChildren();
    queueBox.hidden=!queue.length;
    updateActions();
    if(!queue.length)return;
    queueBox.append(el("strong","待建清單"));
    queue.forEach((entry,i)=>{
      const label=[i+1,uiText(treeMethodSpec(entry.key).label),entry.setup,entry.tool||uiText("手動設定"),
        entry.ids.length?uiText("已選 {n} 個幾何",{n:entry.ids.length}):uiText(entry.geometry?"待選幾何":"使用工法參數")].join(" · ")+" ×";
      const remove=projectButton(queueBox,label,()=>{queue.splice(i,1);renderQueue();});
      remove.setAttribute("aria-label",uiText("移除清單第 {n} 道工法",{n:i+1}));
    });
    queueBox.lastChild.scrollIntoView({block:"nearest",inline:"nearest"});
  }
  // Only explicitly queued entries are created when a queue exists.
  function updateActions(){
    const blocked=!active || !!active.unavailable;
    stage.disabled=blocked;
    submit.disabled=change ? blocked || current===change.key : !queue.length && blocked;
    if(!change)submit.textContent=queue.length ? uiText("建立清單內 {n} 道草稿",{n:queue.length}) : uiText("建立草稿");
  }
  function renderDetail(){
    detail.replaceChildren();
    detail.scrollTop=0;
    status.textContent="";
    if(!active){
      detail.append(el("p","沒有符合條件的工法。請調整搜尋或篩選。"));
      updateActions();return;
    }
    const {spec,key,role,unavailable,reuse}=active;
    const title=el("div",undefined,"method-title");
    title.append(el("h3",spec.label));
    const star=projectButton(title,"",()=>{
      if(favorites.has(key))favorites.delete(key);else favorites.add(key);
      try{localStorage.setItem(favoriteKey,JSON.stringify([...favorites]));}catch{ /* Session only. */ }
      if(show.value==="star")refresh();else updateStar();
    });
    function updateStar(){
      const on=favorites.has(key);
      star.textContent=on?"★":"☆";
      star.setAttribute("aria-label",uiText(on?"取消常用":"設為常用"));
      star.setAttribute("aria-pressed",String(on));
      const mark=list.querySelector('[aria-selected="true"] .method-mark');
      if(mark)mark.textContent=on?"★":"";
    }
    detail.append(title,uiVerbatim(el("code",key+" · "+spec.axes)),el("p",spec.scope));
    updateStar();
    if(unavailable){
      detail.append(el("p",unavailable,"method-warning"));updateActions();return;
    }
    function choice(label,options,initial){
      const row=el("label"),input=el("select");
      input.setAttribute("aria-label",label);
      choices(input,options,initial);
      row.append(el("span",label),input);
      detail.append(row);
      return input;
    }
    if(change){
      detail.append(el("p",uiText("所需刀型 · {role}",{role:uiText(role)})));
      detail.append(el("p",key===change.key?"目前使用的工法":"切換後可修改參數，重新計算才會套用。","method-hint"));
      updateActions();return;
    }
    const defaults=methodDraftSettings(part,key,picks);
    const setup=choice("使用裝夾",Object.fromEntries(part.setups.map(s=>[s.id,s.id+" · G"+s.wcs])),defaults.setup);
    for(const opt of setup.options)uiVerbatim(opt);
    const geometry={};
    if(reuse)geometry.reuse=uiText("沿用選取的 {n} 個幾何",{n:picks.ids.length});
    if(cad && cadModes[key])geometry.pick=uiText("重新選取{kind}",{kind:uiText(sources[cadModes[key]])});
    if(key!=="native_ball_uv")geometry.params="使用工法參數";
    const source=choice("加工幾何來源",geometry,Object.keys(geometry)[0]);
    const tool=choice("刀具選擇",{},"");
    const hint=el("p",undefined,"method-hint");
    detail.append(hint);
    function refreshTools(){
      const matching=methodToolsFor(part,key,source.value==="reuse"?picks:null);
      const chosen=matching.find(t=>t.id===(tool.value || defaults.tool)) ?? matching[0];
      tool.replaceChildren();
      for(const t of matching){
        const number="T"+t.slot;
        const entry=uiVerbatim(el("option",number+" · "+uiText(treeToolRoles[t.role])+" Ø"+t.diameter_mm+(t.id===number?"":" · "+t.id)));
        entry.value=t.id;tool.append(entry);
      }
      const manual=el("option",uiText("手動設定{role}",{role:uiText(role)}));manual.value="";
      tool.append(manual);tool.value=chosen?.id ?? "";
      hint.textContent=[!matching.length && uiText("沒有符合條件的庫刀，請在草稿中設定刀具。"),
        source.value==="params"?uiText("使用預設參數，請核對尺寸與座標。"):
        source.value==="pick"?uiText(cadHint(key,cadModes[key])):picks.ids.slice(0,5).join(", ")].filter(Boolean).join(" ");
    }
    refreshTools();source.onchange=refreshTools;
    readChoice=()=>({key,setup:setup.value,tool:tool.value,geometry:source.value!=="params",
      ids:source.value==="reuse"?[...defaults.ids]:[],rings:source.value==="reuse"?structuredClone(defaults.rings):[]});
    updateActions();
  }
  function select(row){
    if(!row)return;
    const previous=list.querySelector('[aria-selected="true"]');
    if(previous)previous.setAttribute("aria-selected","false");
    active=row;current=row.key;
    row.node.setAttribute("aria-selected","true");
    list.setAttribute("aria-activedescendant",row.node.id);
    row.node.scrollIntoView({block:"nearest",container:"nearest"});
    renderDetail();
  }
  function refresh(){
    const tokens=search.value.toLowerCase().trim().split(/\s+/).map(clean).filter(Boolean);
    const filter=show.value;
    filtered=data.filter(row=>{
      if(family.value!=="all" && row.spec.family!==Number(family.value))return false;
      if(filter!=="all" && !allowed.has(row.key))return false;
      if(filter==="tools" && (!row.tools.length || row.unavailable))return false;
      if(filter==="star" && !favorites.has(row.key))return false;
      if(filter==="picked" && (!row.reuse || row.unavailable))return false;
      return tokens.every(q=>row.words.some(w=>w.includes(q)));
    });
    // Prefer an exact code or title match, then a partial name match over a family match.
    const rank=r=>tokens.length && r.words.slice(0,3).includes(tokens.join(""))?0:
      tokens.every(q=>r.words.slice(0,3).some(w=>w.includes(q)))?1:2;
    filtered.sort((a,b)=>rank(a)-rank(b)||Number(!!a.unavailable)-Number(!!b.unavailable)||a.spec.family-b.spec.family);
    list.replaceChildren();list.removeAttribute("aria-activedescendant");
    tally.textContent=uiText("找到 {n} 種工法",{n:filtered.length});
    for(const row of filtered){
      const node=row.node=el("div",undefined,"method-option");
      node.id="method-option-"+row.key;node.dataset.method=row.key;
      node.setAttribute("role","option");node.setAttribute("aria-selected","false");
      const label=el("span");
      label.append(el("strong",row.spec.label),el("span",favorites.has(row.key)?"★":"","method-mark"));
      const descriptor=el("small",row.unavailable?uiText("目前無法使用"):row.reuse?uiText("可沿用幾何"):
        row.tools.length?uiText("{n} 把庫刀",{n:row.tools.length}):uiText("手動選刀"));
      if(row.unavailable)node.classList.add("method-locked");
      node.append(label,descriptor,uiVerbatim(el("code",row.key+" · "+uiText(row.role))));
      node.onclick=()=>{if(active!==row)select(row);list.focus({preventScroll:true});};
      list.append(node);
    }
    active=null;
    if(!filtered.length){renderDetail();return;}
    select((!tokens.length && filtered.find(r=>r.key===current)) || filtered[0]);
  }
  function move(e){
    if(e.key==="Escape" && !e.isComposing){e.preventDefault();dialog.close();return;}
    if(e.isComposing || e.altKey || e.metaKey || e.ctrlKey || !filtered.length)return;
    const n=filtered.indexOf(active);
    if(e.key==="Enter"){
      e.preventDefault();
      if(queue.length && !stage.disabled)stage.click();else if(!submit.disabled)submit.click();
      return;
    }
    const keys={ArrowUp:n-1,ArrowDown:n+1};
    if(e.currentTarget===list)Object.assign(keys,{Home:0,End:filtered.length-1});
    if(!Object.hasOwn(keys,e.key))return;
    e.preventDefault();select(filtered[Math.max(0,Math.min(keys[e.key],filtered.length-1))]);
  }
  function commit(){
    if(submit.disabled)return;
    try{
      if(base!==partDraft || ticket!==partTicket || revision!==cadRevision)throw Error(uiText("專案已變更，請重新計算刀路。"));
      if(change){
        dialog.close();change.switchMethod(current);return;
      }
      const selected=queue.length?queue:[readChoice()];
      const list=partToolpathDrafts(part),previous=list.length;
      let drafts;
      try{
        drafts=selected.map(settings=>newToolpathDraft(part,cad,null,settings.key,settings));
        if(part!==base && !replaceWorkpiece(part,"cad",undefined,false)){
          list.length=previous;return;
        }
      }catch(e){list.length=previous;throw e;}
      dialog.close();
      revealToolpathDraft(part,drafts[0]);
      note(uiText("已建立 {n} 道草稿，請核對刀具、幾何與參數後計算。",{n:drafts.length}));
    }catch(e){status.textContent=uiText(e.message);}
  }
  search.oninput=family.onchange=show.onchange=refresh;
  search.onkeydown=list.onkeydown=move;
  dialog.onclose=()=>dialog.remove();
  dialog.showModal();
  renderQueue();refresh();search.focus();
}
function methodBrowserButton(host,cad,matching) {
  const button=projectButton(host,"選工法新增",()=>{
    const part=toolpathDestination(cad,matching);
    const selected=part===partDraft && page===12 ? selectedTreeItem(part)?.item : null;
    const picks=selected ? {...selected,method:selected.job.method} : cad && cadSelections.get(cad);
    browseMethods(part,part.cad,picks);
  });
  button.className="method-browse";
  return button;
}
function addMethodBrowserLink(method,part,cad,switchMethod) {
  const row=method.closest(".orca-row");
  const browse=projectButton(row.parentElement,"搜尋並切換工法",()=>browseMethods(part,cad,null,{key:method.value,switchMethod}));
  browse.className="method-switch";
  row.after(browse);
}

// Only copy the same kind of CAD selection, never derived toolpath data.
function methodCanReuse(cad,key,picks) {
  const kind=cadModes[key];
  return !!(cad && kind && picks?.geometry!==false && picks?.ids?.length &&
    cadModes[picks.method]===kind && (key!=="native_ball_uv" || picks.ids.length===1));
}
function methodToolsFor(part,key,picks) {
  const circle=methodCanReuse(part.cad,key,picks) && cadModes[key]==="hole_edges" &&
    part.cad.edges.find(edge=>edge.id===picks.ids[0])?.circle;
  const opening=circle ? 2*circle.radius_mm : CAM_METHODS.fields.hole_dia.default;
  // Some operations have an independent finished diameter or a precomputed path.
  // Don't let a standard 3 mm drill override a 10 mm reamer in a new draft.
  const fixed=key==="adaptive_pocket" ? CAM_METHODS.fields.prepared.default.diameter :
    cadFixedOpening.has(key) ? opening : circle && cadDrillSized.has(key) ? opening : null;
  return treeTools(part,key).filter(t=>t.slot<=toolCapacity(part) && t.remaining_min!==0 &&
    (fixed===null || Math.abs(fixed-t.diameter_mm)<1e-6) &&
    (key!=="countersink" || t.diameter_mm>=opening)).sort((a,b)=>a.slot-b.slot);
}
function methodDraftSettings(part,key,picks) {
  const reuse=methodCanReuse(part.cad,key,picks);
  const setup=part.setups.find(s=>s.id===picks?.setup) ?? part.setups[0];
  const tools=methodToolsFor(part,key,picks);
  const tool=tools.find(t=>t.id===picks?.tool || t.id===picks?.choice?.id) ?? tools[0];
  return {setup:setup.id,tool:tool?.id ?? "",geometry:!!(part.cad && cadModes[key]),
    ids:reuse ? picks.ids : [], rings:reuse && key==="poly_pocket" ? picks.rings ?? [] : []};
}
// Select a subset without consuming any drafts. The inspected project stays
// private until explicit confirmation, including tools the planner creates.
function batchDraftDialog(part) {
  const ticket=partTicket, drafts=partToolpathDrafts(part);
  const dialog=el("dialog",undefined,"method-browser method-batch");
  dialog.setAttribute("aria-label","批次試算草稿");
  const head=el("header"), list=el("section"), footer=el("footer");
  const info=el("p","依清單順序接在現有工序之後。未勾選的草稿會保留，並繼續暫停 NC 匯出。","editor-hint");
  const status=el("div",undefined,"method-message"), report=el("p",undefined,"edit-check");
  status.setAttribute("role","status");
  head.append(el("h2","批次試算草稿"),uiVerbatim(el("span",part.name)));
  projectButton(head,"取消",()=>dialog.close());
  dialog.append(head,info,list,report,footer);
  const blocked=cadRebindPending(part) ? "請先修正其餘 CAD 參照。" :
    part.operations.some(op=>toolpathDirty.has(op)) ? "請先重算或放棄既有工序的修改。" : "";
  let controller, preview;
  const rows=drafts.map(item=>{
    const row=el("div"), choice=el("label"), box=el("input"), text=el("span"), result=el("span");
    box.type="checkbox";box.setAttribute("aria-label",item.id);
    const bound=treeGeometryMode(part.cad,item.job.method,item);
    const problem=[...item.errors.values()][0] || (item.manual && "需選工法") ||
      (bound && !item.ids.length && "請先在中央 3D 視圖選取加工幾何。") ||
      (bound && item.rings.some(r=>!r.length) && "每個島邊界都需要選取邊。");
    box.checked=!problem;
    box.onchange=reset;
    text.append(uiVerbatim(el("strong",item.id+" · "+uiText(treeMethodSpec(item.job.method).label))),
      uiVerbatim(el("small",[item.setup,item.tool||uiText("手動設定"),
        bound?item.ids.join(", "):uiText("使用工法參數")].filter(Boolean).join(" · "))));
    choice.append(box,text);
    row.append(choice,result);
    if(problem){result.textContent=uiText(problem);result.className="error";}
    projectButton(row,"編輯工法",()=>{dialog.close();revealToolpathDraft(part,item);});
    list.append(row);
    return {item,box,result,problem};
  });
  footer.append(status);
  const trial=projectButton(footer,"試算刀路",calculate);
  const apply=projectButton(footer,"套用已試算草稿",()=>{
    try {
      commitToolpathEdits(preview.edits,preview.candidate);
      dialog.close();
    } catch(e) { reset();status.textContent=uiText(e.message); }
  });
  apply.className="primary";
  function refresh() {
    for(const {box,problem} of rows)box.disabled=!!problem || !!controller;
    trial.textContent=uiText(controller?"取消試算":"試算刀路");
    trial.disabled=!!blocked || !rows.some(row=>row.box.checked);
    apply.disabled=!preview || !!controller;
  }
  function reset() {
    preview=null;
    report.hidden=true;
    for(const row of rows)if(!row.problem)row.result.textContent="";
    status.textContent=uiText(blocked || "已選 {count} 道草稿",{count:rows.filter(row=>row.box.checked).length});
    refresh();
  }
  async function calculate(){
    if(controller){controller.abort();return;}
    controller=new AbortController();
    const {signal}=controller;
    reset();
    status.textContent=uiText("計算刀路");
    const selected=rows.filter(row=>row.box.checked);
    const edits=selected.map(({item})=>({kind:"draft",item}));
    const active=()=>dialog.open && dialog.isConnected && !signal.aborted;
    try {
      const candidate=await planToolpathEdits(edits[0],ticket,null,active,edits,signal,true);
      if(candidate.repairing)throw Error(uiText("請先修正其餘 CAD 參照。"));
      const {events,scope,verdict}=candidate.summary;
      let valid=!events.count && ["passed","limited"].includes(verdict);
      for(const {item,result} of selected) {
        const op=candidate.result.operations.find(o=>o.id===item.id);
        const count=op?.plan?.moves?.length ?? 0;
        if(!count)valid=false;
        result.textContent=[op?.tool,uiText("{count} 個刀位",{count})].filter(Boolean).join(" · ");
      }
      const gaps=scope.not_checked.map(k=>uiText(inspectionGaps[k]??k));
      report.hidden=false;
      report.classList.toggle("error",!valid);
      report.dataset.verdict=verdict;
      report.textContent=[uiText("僅供虛擬驗證"),uiText(inspectionVerdicts[verdict]??"待確認"),inspectionCounts(events),
        events.first?.op,gaps.length && uiText("未檢查項目包含 {items}",{items:gaps.join(", ")})].filter(Boolean).join(" · ");
      if(valid)preview={edits,candidate};
      status.textContent=uiText(valid?"試算完成，尚未套用。":"請修正上述問題再試算。");
    } catch(e) {
      status.textContent=signal.aborted ? uiText("已取消試算。") : uiText(nativeFaceError(e.message));
    } finally {
      controller=null;
      refresh();
    }
  }
  dialog.onclose=()=>{controller?.abort();dialog.remove();};
  reset();
  document.body.append(dialog);
  dialog.showModal();
}

function canRemoveOperation(part,index) {
  const id=part.operations[index].id;
  const users=[];
  for(const op of part.operations){
    if(op.stock_from===id || toolpathEdits.get(op)?.stockFrom===id)users.push(op.id);
  }
  for(const draft of partToolpathDrafts(part))if(draft.stockFrom===id)users.push(draft.id);
  if(users.length){
    note(uiText("{id} 的剩料仍供 {users} 使用。請先變更這些工序的剩料來源。",{id,users:users.join(", ")}),true);
    return false;
  }
  if(part.dual_channels?.some(pair=>pair.first===id || pair.second===id)){
    note(uiText("請先解除 {id} 的雙通道配對。",{id}),true);
    return false;
  }
  return true;
}
function canReorderOperation(part,i,j) {
  const earlier=part.operations[Math.min(i,j)], later=part.operations[Math.max(i,j)];
  if(later.stock_from===earlier.id || toolpathEdits.get(later)?.stockFrom===earlier.id){
    note(uiText("{source} 提供剩料，必須排在 {target} 之前。",{source:earlier.id,target:later.id}),true);
    return false;
  }
  for(const pair of part.dual_channels ?? []){
    const member=[pair.first,pair.second].find(id=>id===earlier.id || id===later.id);
    if(member){
      note(uiText("請先解除 {id} 的雙通道配對。",{id:member}),true);
      return false;
    }
  }
  return true;
}
