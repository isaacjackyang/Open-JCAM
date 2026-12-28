// Read the committed operation and the editor's private copy side by side.
// Bind to the actual controls so a diagnostic can reopen JSON and focus the field.
function toolpathEditReview({part,current,head,inspector,fields,run,mode,dirty,switchMethod}) {
  const {item,op} = current, job = item.job, raw = rawInputsFor(item);
  const button = el("button",undefined,"edit-review-open");
  button.type="button";
  button.setAttribute("aria-haspopup","dialog");
  head.append(button);
  // Link modes add and remove controls without replacing the whole inspector.
  const controls = ()=>[...inspector.querySelectorAll("input,select,textarea")];
  const byPath = path=>controls().find(node=>node.dataset.param===path);
  const target = label=>controls().find(node=>{
    const name=node.getAttribute("aria-label");
    return name===label || name===uiText(label);
  });
  function issueTarget(k) {
    if (k.startsWith("links.") || k.startsWith("corner_slowdown.")) return byPath(k);
    if (fields.has(k)) return fields.get(k).input;
    if (k==="toolChoice") return inspector.querySelector('.tool-selector [aria-invalid="true"]:not([readonly])') ??
      target(item.toolChoice.mode==="auto"?"刀路刀具":"刀型");
    return target(({id:"刀路名稱",safePlane:"安全平面 Z",zTop:"Z 上限",zBottom:"Z 下限",z:"Z 上限",
      stockBottom:"來源毛坯底部 Z (mm)",nativeSideDistance:"側移上限 (mm)",nativeSideTurns:"側移轉折上限"})[k]);
  }
  function problems() {
    const items = Array.from(item.errors,([k,message])=>({message,control:issueTarget(k)}));
    if (item.manual) items.push({message:"需選工法",control:target("刀路加工工法")});
    if (mode && (!item.ids.length || item.rings.some(r=>!r.length))) {
      items.push({message:!item.ids.length?"請先在中央 3D 視圖選取加工幾何。":"每個島邊界都需要選取邊。",
        control:inspector.querySelector(".geometry-read")});
    }
    return items;
  }
  function focus(control) {
    if (!control?.isConnected) return;
    const details=control.closest("details");
    if(details) details.open=true;
    if (!control.matches("input,select,textarea,button"))control.tabIndex=-1;
    control.focus({preventScroll:true});
    control.scrollIntoView({block:"center"});
  }
  function changes() {
    if (!op) return [];
    const rows=[], base=op.job, same=base.method===job.method;
    function diff(label, before, after, undo, control=target(label), format=String) {
      if (before===after) return;
      const text = v=>v==="" || v==null ? "—" : format(v);
      rows.push({label,before:text(before),after:text(after),undo,control});
    }
    function field(k,label,before,format) {
      diff(label,before,raw.get(k)??item[k],()=>{raw.delete(k);item[k]=before;},target(label),format);
    }
    field("id","刀路名稱",op.id);
    field("setup","刀路裝夾",op.setup);
    if (op.path_edits?.actions.length && item.dropPathEdits)
      diff("刀段編修",op.path_edits.actions.length,0,()=>{item.dropPathEdits=false;},inspector.querySelector("[data-reset-path]"));
    diff("加工工法",base.method,job.method,()=>switchMethod(base.method),target("刀路加工工法"),k=>uiText(treeMethodSpec(k).label));
    const limits=supportsToolpathLimits(item,op);
    const restoreMethod=()=>switchMethod(base.method);
    const disabledMethod=target("刀路加工工法");
    const corner=activeCornerFeed(item,op);
    diff("轉角自動減速",!!op.corner_slowdown,!!corner,()=>{
      if(!supportsCornerSlowdown(job.method,op) && !same)return restoreMethod();
      for(const [key] of cornerFeedFields) {
        raw.delete("corner_slowdown."+key);
        item.errors.delete("corner_slowdown."+key);
      }
      item.cornerSlowdown=structuredClone(op.corner_slowdown??null);
      delete item.cornerBackup;
    },byPath("corner_slowdown")??disabledMethod,v=>uiText(v?"啟用":"停用"));
    if(corner)for(const [key,label] of cornerFeedFields) {
      const path="corner_slowdown."+key;
      const baseline=op.corner_slowdown?.[key];
      const edited=raw.get(path)??corner[key];
      const restore=baseline??cornerFeedDefaults[key];
      diff(label,baseline,edited,edited===restore ? null : ()=>{
        raw.delete(path);item.errors.delete(path);item.cornerSlowdown[key]=restore;
      },byPath(path));
    }
    if(limits) {
      diff("限制加工範圍", JSON.stringify(op.machining_region ?? null), JSON.stringify(item.regionLimit ?? null),
        ()=>{
          item.regionLimit=structuredClone(op.machining_region ?? null);
          item.drawing=[...(item.drawing??[]).filter(d=>d.kind!=="region"),
            ...structuredClone((op.drawing??[]).filter(d=>d.kind==="region"))];
        },
        document.querySelector('[data-sketch="region"]'), value=>{
          const region=JSON.parse(value);
          return region ? [region.source, region.side, region.tool_reference, region.clearance_mm ?? 0, JSON.stringify(region.points_mm??region.ids)].join(" · ") : "—";
        });
      field("safePlane","安全平面 Z",op.safe_plane_mm??"");
      field("zTop","Z 上限",op.z_range?.top_mm??"");
      field("zBottom","Z 下限",op.z_range?.bottom_mm??"");
      if(item.zBottom!=="" || op.z_range?.bottom_mode)field("zMode","Z 下限處理",op.z_range?.bottom_mode??"trim",v=>uiText(v==="trim"?"修剪":"壓平"));
    } else if(!same) {
      if(op.machining_region)diff("限制加工範圍",uiText("已套用"),"—",restoreMethod,disabledMethod);
      for(const [label,value] of [["安全平面 Z",op.safe_plane_mm],["Z 上限",op.z_range?.top_mm],["Z 下限",op.z_range?.bottom_mm]]) {
        if(value!==undefined)diff(label,value,"—",restoreMethod,disabledMethod);
      }
    }
    const links=activeToolpathLinks(item,op);
    const restoreLinks=()=>{
      clearLinkInputs(item);
      item.links=structuredClone(op.links??null);
      delete item.linkBackup;
      if(!limits && !same)return restoreMethod();
      if(op.links && item.voxelSource)item.voxelSource="";
    };
    const source=target("進退刀設定")??target("剩料裁切來源")??disabledMethod;
    diff("進退刀設定",!!op.links,!!links,restoreLinks,source,v=>uiText(v?"自訂進退刀":"依工法預設"));
    if(links) {
      for(const f of toolpathLinkFields(links)) {
        const {group,key,path,options,fallback,hint}=f;
        const old=(group ? op.links?.[group] : op.links)?.[key];
        const text=v=>options ? uiText(options[v??fallback]) : v??fallback??uiText(hint);
        const after=raw.has(path)?raw.get(path):text(f.value);
        diff(f.label,text(old),after,()=>{
          clearLinkInputs(item,path);setLinkField(item.links,f,old);
        },byPath(path));
      }
    }
    if (part.material_id) field("manualCutting","切削條件來源",!!op.manual_cutting,v=>uiText(v?"手動設定":"依材料與實際刀具推算"));
    if (same) {
      const bound=!!op.source_sha256 || ["faces","boundary_edges","hole_edges","edge"].some(k=>op[k]?.length);
      if (part.cad && cadModes[job.method] && job.method!=="native_ball_uv") {
        diff("幾何來源",bound,item.geometry,()=>{item.geometry=bound;},target("刀路幾何來源"),v=>uiText(v?"由模型選取面／邊":"使用工法參數"));
      }
      if (mode && bound && !staleCad(op,part.cad)) {
        const ids=cadIds(op,mode), rings=op.island_edges??[];
        diff("加工幾何",JSON.stringify([ids,rings]),JSON.stringify([item.ids,item.rings]),()=>{
          item.ids=[...ids];item.rings=structuredClone(rings);item.region=0;
        },inspector.querySelector(".geometry-read"));
      }
      if (target("首道刀路模型原點"))diff("首道工序模型原點","setup",item.origin,()=>{item.origin="setup";},
        target("首道刀路模型原點"),v=>uiText(v==="setup"?"沿用所選裝夾原點":"依選取幾何定位"));
      if (acceptsVoxelRest(job.method)) {
        const stock=(id,transfer,source)=>[id,transfer?uiText("依裝夾重建高度格")+" "+(transfer.source_bottom_mm??""):"",
          source && uiText(source==="imported"?"匯入的三維剩料":"本專案前序刀路")].filter(Boolean).join(" · ");
        diff("前刀剩料",stock(op.stock_from,op.stock_transfer,op.voxel_rest ? op.voxel_rest_source??"imported":""),
          stock(item.stockFrom,item.stockTransfer,item.voxelSource),()=>{
            item.stockFrom=op.stock_from??""; item.stockTransfer=structuredClone(op.stock_transfer??null);
            item.voxelSource=op.voxel_rest ? op.voxel_rest_source??"imported":"";
            raw.delete("stockBottom");
          },target("前刀剩料工序")??target("剩料裁切來源"));
      }
      const direction=j=>uiText(CAM_METHODS.cut_direction.schema["x-labels"][j.cut_direction??"planned"]??"planned")+
        (j.cut_direction==="zigzag"?" · "+uiText(j.zigzag_retract===false?"不提刀":"提刀"):"");
      diff("切削方向",direction(base),direction(job),()=>{
        delete job.cut_direction;delete job.zigzag_retract;copyCutDirection(job,base);
      });
      if (job.method==="native_ball_uv") {
        const options=p=>JSON.stringify([p.axis_search,p.link_search,p.link_side_mm,p.link_max_turns,p.link_axis_search,!!p.fixture_bounds_mm]);
        diff("刀軸與進退刀",options(base.parameters.native_source),options(job.parameters.native_source),()=>{
          job.parameters.native_source=structuredClone(base.parameters.native_source);
          raw.delete("nativeSideDistance");raw.delete("nativeSideTurns");
        },target("搜尋替代刀軸"));
      }
    }
    // A change of assignment can also affect every use of a turret station.
    const describe = (spec,state)=>{
      try {
        const t=resolveToolChoice(part,spec,state), direction=state.orientations?.[t.slot+":"+t.role] ?? t;
        const profile=Object.keys(profileRoles).filter(k=>t[k]!=null).map(k=>t[k]).join(" / ");
        const orientation=isLathe(part.machine.model) ? [direction.mount_side??"rear",direction.handedness??"right"].join(" / ") : "";
        return [uiText(state.mode==="auto"?"自動對應":"手動選刀"),t.id,uiText(treeToolRoles[t.role]),"Ø"+t.diameter_mm,profile,orientation].filter(Boolean).join(" · ");
      } catch (err) {return uiText(err.message);}
    };
    const assigned=initialToolChoice(part,base,op.tool,op.manual_tool);
    diff("刀路刀具",describe(base,assigned),describe(job,item.toolChoice),same ? ()=>{
      item.toolChoice=assigned;item.tool=op.tool;
      if (isToolDimension(job.method,"angle") && base.parameters.angle!==undefined) job.parameters.angle=base.parameters.angle;
    } : null,target(item.toolChoice.mode==="auto"?"刀路刀具":"刀具直徑 (mm)"));
    // Compare only user-facing parameters. Do not stringify mesh caches or
    // whole workpieces on each keystroke.
    for (const [k,{owner,def,input,storage}] of fields) {
      if (input.disabled) continue;
      const original=owner===job ? base : base.parameters;
      if (!same && !Object.hasOwn(original,k)) continue;
      const before=original[k]??def.default, after=owner[k]??def.default;
      const fmt=v=>v==null ? "" : typeof v==="object" ? JSON.stringify(v) : uiText(def["x-labels"]?.[v]??v);
      if (before===after && !raw.has(storage))continue;
      diff(def.title??k,fmt(before),raw.get(storage)??fmt(after),same ? ()=>{
        raw.delete(storage); rawInputsFor(owner).delete(k);
        if (Object.hasOwn(original,k)) owner[k]=structuredClone(original[k]);
        else delete owner[k];
      } : null,input);
    }
    return rows;
  }
  function refresh() {
    const errors=problems();
    button.classList.toggle("problem",!!errors.length);
    button.textContent=errors.length ? uiText("修正 {n} 項",{n:errors.length})
      : op && toolpathDirty.has(op) ? uiText("檢視變更") : uiText("參數與試算");
    button.title=uiText("比對設定與試算刀路");
    for (const [k,{owner,input}] of fields) {
      const baseline=owner===job?op?.job:op?.job.parameters;
      input.closest(".method-field").classList.toggle("edit-changed",!!op && !input.disabled &&
        (item.errors.has(k) || baseline?.[k]!==owner[k] && typeof owner[k]!=="object"));
    }
  }
  button.onclick=()=>{
    const rows=changes(), errors=problems(), dialog=el("dialog",undefined,"edit-review");
    const title=el("h2","比對設定與試算刀路"), top=el("div",undefined,"edit-review-top");
    dialog.setAttribute("aria-label","比對設定與試算刀路");
    const action=(host,label,fn)=>{
      const b=el("button",label);b.type="button";b.onclick=fn;host.append(b);return b;
    };
    top.append(title,uiVerbatim(el("strong",item.id)));
    action(top,"關閉",()=>dialog.close());
    const content=el("div",undefined,"edit-review-body"), footer=el("footer");
    dialog.append(top,content,footer);
    const find=el("input",undefined,"edit-find"), matches=el("div",undefined,"edit-matches");
    find.type="search";
    find.placeholder=uiText("搜尋參數名稱或代碼，按 Enter 跳至第一筆");
    find.setAttribute("aria-label","搜尋工法參數");
    matches.hidden=true;
    find.oninput=()=>{
      const q=find.value.trim().toLowerCase();
      matches.replaceChildren();
      matches.hidden=!q;
      if (!q) return;
      for (const control of controls()) {
        if (control.disabled || control.closest("[hidden]")) continue;
        const label=control.getAttribute("aria-label")??"", code=control.dataset.param??"";
        if (!label || ![label,uiText(label),code].some(t=>t.toLowerCase().includes(q))) continue;
        const hit=action(matches,uiText(label),()=>{dialog.close();focus(control);});
        if(code) hit.append(uiVerbatim(el("code",code)));
      }
      if (!matches.childElementCount) matches.append(el("span","沒有符合的參數"));
    };
    find.onkeydown=e=>{
      if (e.key==="Enter" && !e.isComposing) { e.preventDefault();matches.querySelector("button")?.click(); }
    };
    content.append(find,matches);
    if(errors.length) {
      content.append(el("h3",uiText("修正 {n} 項",{n:errors.length})));
      for (const {message,control} of errors) {
        const b=action(content,uiText(message),()=>{dialog.close();focus(control);});
        b.classList.add("edit-issue");
      }
    }
    if(rows.length) {
      const grid=el("div",undefined,"edit-comparison");
      for(const label of ["設定","已套用","編輯中",""])grid.append(el("strong",label));
      for(const row of rows) {
        const field=action(grid,uiText(row.label),()=>{dialog.close();focus(row.control);});
        field.disabled=!row.control;
        for (const text of [row.before,row.after]) {
          const cell=uiVerbatim(el("span",text));
          grid.append(cell);
        }
        if(!row.undo){grid.append(el("span"));continue;}
        const restore=action(grid,"還原",()=>{
          dialog.close();
          row.undo();
          if (!button.isConnected) return; // Switching methods already redrew the editor.
          if (op && !item.errors.size && !raw.size && !changes().length &&
              JSON.stringify(op.job)===JSON.stringify(job)) {
            toolpathDirty.delete(op);toolpathEdits.delete(op);
          } else dirty();
          render();
          document.querySelector(".toolpath-editor .edit-review-open")?.focus();
        });
        restore.setAttribute("aria-label",uiText("還原 {field}",{field:uiText(row.label)}));
      }
      content.append(grid);
    }
    if(op) {
      const related=dependentToolpaths(part,current);
      if(related.length)content.append(uiVerbatim(el("p",uiText("連動工序 {ids}",{ids:related.join(", ")}),"edit-dependents")));
    }
    content.append(el("p","試算只使用這道修改及其他已套用的工序。試算不會套用修改，輸出前仍須驗證整件。","editor-hint"));
    const trial=el("section"), status=el("p");
    status.setAttribute("role","status");
    content.append(status,trial);
    let controller;
    const trialButton=action(footer,"試算刀路",async()=>{
      if(controller){controller.abort();return;}
      controller=new AbortController();
      const signal=controller.signal, ticket=partTicket, active=()=>dialog.open && button.isConnected && !signal.aborted;
      apply.disabled=true;
      trialButton.textContent=uiText("取消試算");status.textContent=uiText("計算刀路");
      trial.replaceChildren();
      try {
        const candidate=await planToolpathEdits(current,ticket,null,active,[current],signal,true);
        if(candidate.repairing)throw Error(uiText("請先修正其餘 CAD 參照。"));
        let prior=null;
        if(op && !cadRebindPending(part)) {
          const saved=toolpathPlans.get(part);
          prior=saved?.ticket===ticket ? saved.result : await nativeCall("plan",part,undefined,signal);
        }
        if(!active() || ticket!==partTicket)return;
        const {events,scope,verdict}=candidate.summary;
        const warning=el("p",undefined,"edit-check");
        warning.dataset.verdict=verdict;
        warning.classList.toggle("error",events.count>0);
        const gaps=scope.not_checked.map(k=>uiText(inspectionGaps[k]??k));
        warning.textContent=[uiText("僅供虛擬驗證"),uiText(inspectionVerdicts[verdict]),inspectionCounts(events),
          events.first?.op,gaps.length && uiText("未檢查項目包含 {items}",{items:gaps.join(", ")})].filter(Boolean).join(" · ");
        trial.append(uiVerbatim(warning));
        drawTrialComparison(trial,part,current,prior,candidate);
        status.textContent=uiText("試算完成，尚未套用。");
        trial.scrollIntoView({block:"nearest"});
      } catch(e) {
        status.textContent=signal.aborted?uiText("已取消試算。"):toolpathPlanMessage(e.message);
      } finally {
        controller=null;
        trialButton.textContent=uiText("試算刀路");apply.disabled=run.disabled;
      }
    });
    const apply=action(footer,"套用並重算",()=>{dialog.close();run.click();});
    apply.className="primary";
    trialButton.disabled=apply.disabled=run.disabled || !!errors.length;
    dialog.onclose=()=>{controller?.abort();dialog.remove();};
    inspector.append(dialog);dialog.showModal();
  };
  return {button,refresh};
}

function dependentToolpaths(part,current) {
  const related=new Set([current.op.id]);
  for(const pair of part.dual_channels??[]) {
    if (related.has(pair.first) || related.has(pair.second)) {related.add(pair.first);related.add(pair.second);}
  }
  const sharedTool=Object.keys(current.item.toolChoice?.orientations??{}).length>0;
  for(const [index,op] of part.operations.entries()) {
    if (related.has(op.stock_from) || (op.voxel_rest_source==="in_process" && index>current.index)
      || (sharedTool && op.tool===current.item.tool))related.add(op.id);
  }
  related.delete(current.op.id);
  return [...related];
}

function drawTrialComparison(host,part,current,prior,candidate) {
  const cards=el("div",undefined,"edit-trials");
  const plots=[];
  function show(project,result,id,title) {
    const panel=el("div"), trace=toolpathTrace(result,id);
    const report=result.operations.find(row=>row.id===id);
    panel.append(el("strong",title),uiVerbatim(el("p",[report.tool,
      report.job.feed_mm_min && "F"+report.job.feed_mm_min,report.job.spindle_rpm && "S"+report.job.spindle_rpm].filter(Boolean).join(" · "))));
    cornerFeedReport(panel,report.plan?.corner_slowdown);
    const moves=displayMoves(project,result,report,trace)??[];
    if(moves.length>=2 && moves.every(row=>row.xyz?.length>=3 && row.xyz.slice(0,3).every(Number.isFinite))) {
      let lo=Infinity,hi=-Infinity;
      for(const point of moves) {
        lo=Math.min(lo,point.xyz[2]);hi=Math.max(hi,point.xyz[2]);
      }
      panel.append(el("p",uiText("Z 範圍 {min} 至 {max} mm",{min:+lo.toFixed(4),max:+hi.toFixed(4)})));
      const canvas=el("canvas");
      canvas.width=520;canvas.height=240;
      panel.append(canvas);
      plots.push({moves,canvas,categories:toolpathCategories(moves),title,
        nominal:Math.min(report.job.feed_mm_min,project.machine.linear_rate,
          project.machine.max_cutting_feed_mm_min??Infinity),corner:report.plan.corner_slowdown});
    }
    panel.append(el("small",uiText("{n} 個機台位置",{n:trace.length})));
    cards.append(panel);
  }
  if(prior) show(part,prior,current.op.id,"已套用");
  show(candidate.part,candidate.result,current.item.id,"編輯中");
  if(plots.length) {
    const view=el("select"), label=el("label","比對視圖","edit-view");
    const names={z:"刀位序號與 Z 高度",xy:"XY 投影",xz:"XZ 投影"};
    const hasCorner=plots.some(p=>p.corner);
    if(hasCorner) {
      names.feed="切削進給與累積切削長度";
      for(const {canvas,corner} of plots)if(!corner) {
        canvas.parentElement.querySelector("p").after(el("p",uiText("轉角自動減速")+" · "+uiText("停用"),"corner-off"));
      }
    }
    view.setAttribute("aria-label","比對視圖");
    choices(view,names,hasCorner?"feed":"z");
    label.append(view);host.append(label);
    view.onchange=()=>view.value==="feed" ? drawCornerFeeds(plots,uiText(names.feed))
      : drawEditPlots(plots,view.value,uiText(names[view.value]));
    view.onchange();
  }
  host.append(cards);
  if(plots.length===2) host.append(el("small","兩圖使用共同比例，座標依各自裝夾。"));
}

// Use common bounds across the two paths. The default path-index view exposes
// a depth or clearance edit even on peck cycles whose XY locations never move.
function drawEditPlots(plots,view,name) {
  let x0=Infinity,y0=Infinity,x1=-Infinity,y1=-Infinity;
  const coord=(p,i)=>[view==="z" ? i : p.xyz[0], view==="xy"?p.xyz[1]:p.xyz[2]];
  for(const {moves} of plots) moves.forEach((p,i)=>{
    const [x,y]=coord(p,i);
    x0=Math.min(x0,x);y0=Math.min(y0,y);x1=Math.max(x1,x);y1=Math.max(y1,y);
  });
  const sx=478/Math.max(.01,x1-x0),sy=192/Math.max(.01,y1-y0),scale=Math.min(sx,sy);
  for(const {canvas,moves,categories,title} of plots) {
    const ctx=canvas.getContext("2d");
    canvas.setAttribute("aria-label",uiText(title)+" · "+name);
    ctx.fillStyle="#17262c";ctx.fillRect(0,0,520,240);
    ctx.strokeStyle="#2a434d";ctx.lineWidth=1;ctx.beginPath();
    for(let j=0;j<=4;j++){ctx.moveTo(12,24+48*j);ctx.lineTo(508,24+48*j);}
    ctx.stroke();
    const points=moves.map((p,i)=>{
      const [x,y]=coord(p,i);
      return [260+(x-(x0+x1)/2)*(view==="z"?sx:scale),120-(y-(y0+y1)/2)*(view==="z"?sy:scale)];
    });
    drawToolpathSegments(ctx,points,categories);
  }
}
