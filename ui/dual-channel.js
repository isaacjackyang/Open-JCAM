// A group consists of two adjacent operations, with a barrier at each end.
function dualChannelIssue(part){
  if(hasPendingToolpaths(part))return "請先套用或取消未完成的刀路修改。";
  if(!hasMillingSpindle(part.machine)||!part.machine.turn_blank)return "雙通道加工需要車銑複合機與圓棒毛坯。";
  if(Math.abs(part.machine.park?.[4]??0)>1e-8)return "雙通道的 C 軸停靠角須為 0°。";
  // Even sequential operations are part of the same virtual program.
  for(const op of part.operations){
    if(op.before?.length||op.after?.length)return "雙通道虛擬程式不支援自訂機台動作。";
    if(op.setup!==part.operations[0].setup)return "雙通道加工須使用同一裝夾。";
  }
  return "";
}
function dualChannelButton(host,part){
  const open=el("button","雙通道加工");
  open.type="button";
  open.classList.toggle("primary",!!part.dual_channels);
  open.onclick=()=>{
    twinState.get(part)?.stop?.();
    const dialog=el("dialog",undefined,"dual-editor"), form=el("form");
    dialog.setAttribute("aria-label",uiText("雙通道加工"));
    dialog.append(form);
    form.append(el("h2","雙通道加工"),el("p","勾選相鄰工序同步加工。CH1 使用原刀座，CH2 在對向刀座。兩刀退回後才開始下一組。"));
    const ticket=partTicket,issue=dualChannelIssue(part);
    if(issue)form.append(el("p",issue,"error"));
    const tools=new Map(part.tools.map(t=>[t.id,t])), rows=[];
    const live=t=>["live_axial","live_radial"].includes(t?.role);
    const choices=el("section");
    for(let i=1;i<part.operations.length;i++){
      const a=part.operations[i-1],b=part.operations[i],t=tools.get(a.tool),u=tools.get(b.tool);
      const mixed=t?.role==="turn";
      if(!live(u)||(!mixed&&!live(t)))continue;
      const mode=mixed?"turn_mill":"twin_mill";
      const old=part.dual_channels?.find(g=>g.first===a.id&&g.second===b.id&&g.mode===mode);
      const box=el("section",undefined,"dual-pair"),label=el("label"), check=el("input");
      check.type="checkbox";
      label.append(check,el("strong",mixed?"車銑同切":"雙銑同切"));
      box.append(label);
      for(const [j,o] of [a,b].entries()){
        const line=el("div");
        line.append(uiVerbatim(el("b","CH"+(j+1)+"  "+o.id+" · "+o.tool)),el("span",treeMethodSpec(o.job.method)?.label??o.job.method));
        box.append(line);
      }
      const wrap=b.job.method==="wrap_c"&&b.job.parameters.wrap;
      const reason=t.slot===u.slot?"請使用不同刀號":a.setup!==b.setup?"請使用相同裝夾":
        a.job.method==="turn_thread"?"螺紋同步或連續 C 軸輪廓不能與車削共用主軸。":
        mixed&&wrap&&wrap.some(p=>Math.abs(p[1]-wrap[0][1])>1e-8)?"車削時無法同時指定連續 C 軸輪廓":"";
      check.disabled=!!(reason||issue);
      check.checked=!!old&&!reason&&!rows.some(r=>r.i===i-1&&r.check.checked);
      const settings=el("div",undefined,"dual-settings");
      function number(title,v,max){
        const line=el("label"), field=el("input");
        field.type="number";field.min=0;field.max=max;field.step="any";field.required=true;field.value=v;
        line.append(el("span",title),field);settings.append(line);return field;
      }
      const delay=number("CH2 延遲（秒）",old?.delay_s??0,86400);
      const clearance=number("最小間隙（mm）",old?.clearance_mm??0,1000);
      box.append(settings,el("p",reason||(mixed?"工件連續旋轉，偏心銑削會形成環槽。去料以整圈包絡估算，分度孔請分開加工。":"兩刀共用 C 軸，不同分度須等待。若無法同步，請分開加工。"),reason?"error":"editor-hint"));
      choices.append(box);
      rows.push({i,check,box,delay,clearance,settings,first:a.id,second:b.id,mode});
      check.oninput=()=>{
        if(check.checked)for(const row of rows)if(Math.abs(row.i-i)===1)row.check.checked=false;
      };
    }
    const status=el("p"),preview=el("div"),actions=el("div",undefined,"row actions");
    status.setAttribute("role","status");
    preview.setAttribute("aria-live","polite");
    const cancel=el("button","取消"),clear=el("button","全部分開加工"),trial=el("button","試算排程"),save=el("button","套用並模擬","primary");
    cancel.type=clear.type=trial.type="button";save.type="submit";
    let planning=null;
    function refresh(){
      for(const r of rows){
        r.settings.hidden=!r.check.checked;
        r.delay.disabled=r.clearance.disabled=!!issue||!r.check.checked;
        r.box.classList.toggle("selected",r.check.checked);
      }
      save.disabled=trial.disabled=!!planning||!!issue||!rows.some(r=>r.check.checked);
      clear.disabled=!!planning||!part.dual_channels||hasPendingToolpaths(part);
    }
    refresh();
    if(!rows.length)choices.append(el("p","先加入相鄰的車削與動力刀工序，或兩道動力刀工序。"));
    if(rows.filter(r=>r.check.checked).length<(part.dual_channels?.length??0))choices.append(el("p","原配對已失效，請重新配對或改為分開加工。","error"));
    cancel.onclick=()=>dialog.close();
    actions.append(cancel,clear,trial,save);
    form.append(choices,el("p","雙通道僅供虛擬模擬與回讀，無法直接上機。","editor-hint"),preview,status,actions);
    function current(){
      if(!dialog.open)return false;
      if(ticket===partTicket&&part===partDraft&&!hasPendingToolpaths(part))return true;
      status.className="error";status.textContent=uiText("專案已變更，請重新計算刀路。");
      save.disabled=trial.disabled=clear.disabled=true;
      return false;
    }
    function apply(next){
      dialog.close();
      treeSelection=null;twinJumpOp=null;cadTwinMode=true;
      openPart(next,partSelected,"cad");
    }
    clear.onclick=()=>{
      if(clear.disabled||!current())return;
      const next={...part};delete next.dual_channels;
      apply(next);
    };
    form.oninput=()=>{
      planning?.abort();planning=null;
      preview.replaceChildren();status.textContent="";
      refresh();current();
    };
    async function plan(commit){
      if(save.disabled||!form.reportValidity()||!current())return;
      const pairs=rows.filter(r=>r.check.checked).map(r=>({first:r.first,second:r.second,mode:r.mode,
        delay_s:r.delay.valueAsNumber,clearance_mm:r.clearance.valueAsNumber}));
      const next={...part,dual_channels:pairs};
      const request=planning=new AbortController();
      preview.replaceChildren();status.className="editor-hint";status.textContent=uiText("計算中…");
      refresh();
      try{
        const result=await nativeCall("plan",next,undefined,request.signal);
        if(request!==planning||!current())return;
        if(commit){apply(next);return;}
        dualSummary(preview,result.schedule,null,true);
        status.textContent=uiText("排程試算僅顯示運動時間，套用後再檢查碰撞與間隙。");
        preview.scrollIntoView({block:"nearest"});
      }catch(err){
        if(request!==planning||!current())return;
        status.className="error";status.textContent=err.message;
      }finally{
        if(request===planning){planning=null;refresh();current();}
      }
    }
    trial.onclick=()=>plan(false);
    form.onsubmit=e=>{e.preventDefault();plan(true);};
    dialog.onclose=()=>{planning?.abort();dialog.remove();};
    document.body.append(dialog);dialog.showModal();
  };
  host.append(open);
}
function dualSummary(host,schedule,stock,preview=false){
  const box=el("section",undefined,"dual-summary");
  box.append(el("strong",preview?"試算排程":"雙通道虛擬模擬"));
  const seconds=s=>s.toFixed(2)+" s";
  box.append(el("p",uiText("運動時間")+" "+seconds(schedule.elapsed_motion_s)+" · "+uiText("分開加工")+" "+seconds(schedule.serial_motion_s)));
  for(const g of schedule.groups){
    const timing=seconds(g.start_s)+" – "+seconds(g.end_s);
    box.append(uiVerbatim(el("b",g.second?g.first+" + "+g.second:g.first)),
      el("p",timing+" · "+(g.second?uiText("同時進給")+" "+seconds(g.overlap_s):uiText("分開加工"))));
    if(g.rotating)box.append(el("p","工件連續旋轉，銑削按整圈包絡估算。","editor-hint"));
  }
  if(stock)for(const channel of [1,2]){
    const volume=stock.passes.filter(p=>p.channel===channel).reduce((v,p)=>v+p.removed_mm3,0);
    box.append(el("div","CH"+channel+" · "+uiText("去料量")+" "+volume.toFixed(2)+" mm³"));
  }
  host.append(box);
}

// Called only after the existing whole-part checks and combined NC readback.
function dualChannelFiles(host,part,channels,ticket){
  host.querySelector(".dual-files")?.remove();
  const panel=el("section",undefined,"dual-files dual-summary"),row=el("div",undefined,"row actions");
  const {barriers,wait_s}=channels.interlocks;
  panel.append(el("strong","雙通道同步檔（虛擬）"),
    uiVerbatim(el("p",uiText("同步點 {n} 個，CH1 等待 {a} s，CH2 等待 {b} s。",
      {n:barriers,a:wait_s[0].toFixed(3),b:wait_s[1].toFixed(3)}))),
    el("p","每組先就緒，兩側退回停靠點後才換組。兩份檔案須配對回讀，僅供模擬。","editor-hint"),row);
  const controls=[],status=el("p");
  status.setAttribute("role","status");
  const valid=()=>panel.isConnected && part===partDraft && ticket===partTicket && !hasPendingToolpaths(part);
  const inputs=[];
  for(const key of ["ch1","ch2"]){
    const button=el("button",key==="ch1"?"下載 CH1":"下載 CH2");
    button.type="button";
    button.onclick=()=>{
      if(!valid()){status.textContent=uiText("專案已變更，請重新計算刀路。");return;}
      downloadText(part.name+"."+key+".virtual.jsonl",channels[key],"application/x-ndjson");
    };
    const label=el("label",key.toUpperCase()), field=el("input");
    field.type="file";field.accept=".jsonl";
    field.onchange=()=>{status.textContent="";verify.disabled=inputs.some(f=>!f.files.length);};
    label.append(field);panel.append(label);row.append(button);inputs.push(field);controls.push(button,field);
  }
  const verify=el("button","回讀兩通道同步檔");
  verify.type="button";verify.disabled=true;controls.push(verify);
  verify.onclick=async()=>{
    if(!valid()){status.textContent=uiText("專案已變更，請重新計算刀路。");return;}
    controls.forEach(c=>c.disabled=true);
    status.className="editor-hint";status.textContent=uiText("計算中…");
    try{
      const [ch1,ch2]=await Promise.all(inputs.map(f=>f.files[0].text()));
      const nc=JSON.stringify({format:channels.format,ch1,ch2});
      const read=await nativeCall("verify",{project:part,nc});
      if(!valid())throw Error(uiText("專案已變更，請重新計算刀路。"));
      if(read.verification!=="virtual_channel_pair_readback")throw Error(uiText("未取得雙通道回讀結果。"));
      status.textContent=uiText("兩通道握手、共用 C 軸與 {n} 段運動均相符。",{n:read.interlocks.ticks});
    }catch(error){status.className="error";status.textContent=error.message;}
    finally{controls.forEach(c=>c.disabled=!valid());}
  };
  panel.append(verify,status);
  host.querySelector(".inspection-card")?.after(panel);
}
