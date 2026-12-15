// A group consists of two adjacent operations, with a barrier at each end.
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
      const reason=t.slot===u.slot?"請使用不同刀號":a.setup!==b.setup?"請使用相同裝夾":
        mixed&&b.job.method==="wrap_c"?"車削時無法同時指定連續 C 軸輪廓":"";
      check.disabled=!!reason;
      check.checked=!!old&&!reason;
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
      check.onchange=()=>{
        if(check.checked)for(const row of rows)if(Math.abs(row.i-i)===1)row.check.checked=false;
        refresh();
      };
    }
    function refresh(){
      for(const r of rows){
        r.settings.hidden=!r.check.checked;
        r.delay.disabled=r.clearance.disabled=!r.check.checked;
        r.box.classList.toggle("selected",r.check.checked);
      }
    }
    refresh();
    if(!rows.length)choices.append(el("p","先加入相鄰的車削與動力刀工序，或兩道動力刀工序。"));
    if(rows.filter(r=>r.check.checked).length<(part.dual_channels?.length??0))choices.append(el("p","原配對已失效，請重新配對或改為分開加工。","error"));
    const status=el("p",undefined,"error"),actions=el("div",undefined,"row actions");
    const cancel=el("button","取消"),clear=el("button","全部分開加工"),save=el("button","套用並模擬","primary");
    cancel.type=clear.type="button";save.type="submit";
    cancel.onclick=()=>dialog.close();
    clear.onclick=()=>{for(const r of rows)r.check.checked=false;refresh();form.requestSubmit();};
    actions.append(cancel,clear,save);
    form.append(choices,el("p","雙通道僅供虛擬模擬與回讀，無法直接上機。","editor-hint"),status,actions);
    form.onsubmit=async e=>{
      e.preventDefault();
      const next={...part};
      const pairs=rows.filter(r=>r.check.checked).map(r=>({first:r.first,second:r.second,mode:r.mode,
        delay_s:r.delay.valueAsNumber,clearance_mm:r.clearance.valueAsNumber}));
      if(pairs.length)next.dual_channels=pairs;
      else delete next.dual_channels;
      const ticket=partTicket;
      save.disabled=clear.disabled=true;
      try{
        if(pairs.length)await nativeCall("plan",next);
        if(!dialog.open||ticket!==partTicket)return;
        dialog.close();cadTwinMode=true;openPart(next,partSelected,"cad");
      }catch(err){status.textContent=err.message;}
      finally{save.disabled=clear.disabled=false;}
    };
    dialog.onclose=()=>dialog.remove();
    document.body.append(dialog);dialog.showModal();
  };
  host.append(open);
}
function dualSummary(host,schedule,stock){
  const box=el("section",undefined,"dual-summary");
  box.append(el("strong","雙通道虛擬模擬"));
  const seconds=s=>s.toFixed(2)+" s";
  box.append(el("p",uiText("運動時間")+" "+seconds(schedule.elapsed_motion_s)+" · "+uiText("分開加工")+" "+seconds(schedule.serial_motion_s)));
  for(const g of schedule.groups.filter(g=>g.second)){
    box.append(uiVerbatim(el("b",g.first+" + "+g.second)),el("p",uiText("同時進給")+" "+seconds(g.overlap_s)));
    if(g.rotating)box.append(el("p","工件連續旋轉，銑削按整圈包絡估算。","editor-hint"));
  }
  if(stock)for(const channel of [1,2]){
    const volume=stock.passes.filter(p=>p.channel===channel).reduce((v,p)=>v+p.removed_mm3,0);
    box.append(el("div","CH"+channel+" · "+uiText("去料量")+" "+volume.toFixed(2)+" mm³"));
  }
  host.append(box);
}
