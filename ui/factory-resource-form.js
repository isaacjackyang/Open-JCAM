// Keep edited rows local until the settings dialog is explicitly saved.
// The order editor instead publishes a fresh array for each scheduling trial.
const factoryResourceFormKinds={
  tool:["刀具","支"],fixture:["治具","套"],material:["材料","件"],
  operator:["人員","人"],heat:["熱處理","爐"],inspect:["檢驗","站"]
};
function factoryResourceName(kind){
  return uiText(factoryResourceFormKinds[kind]?.[0]??kind);
}
const factoryResourceFormUI=(()=>{
  const add=factoryScheduleNode,button=factoryScheduleButton,kinds=factoryResourceFormKinds;
  const key=r=>JSON.stringify([r.kind,r.id]);
  const validId=id=>typeof id==="string"&&!!id&&id.trim()===id&&[...id].length<=128&&
    !/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069\ud800-\udfff]/u.test(id);
  const unit=k=>uiText(kinds[k][1]);
  function field(host,title,name,type,value,update,min=0,max=10000000){
    const wrap=add(host,"label",undefined,"fs-field fr-"+name);
    add(wrap,"span",title);
    const input=add(wrap,type==="select"?"select":"input");
    input.dataset.resource=name;
    input.required=true;
    if(type==="select"){
      for(const k of Object.keys(kinds))add(input,"option",factoryResourceName(k)).value=k;
    }else{
      input.type=type;input.autocomplete="off";
      if(type==="number"){input.min=min;input.max=max;input.step=1;}
      if(type==="text")input.maxLength=128;
    }
    input.value=value??"";
    if(type==="text")uiVerbatim(input).title=input.value;
    input.addEventListener(type==="select"?"change":"input",()=>{
      if(type==="text")input.title=input.value;
      const val=type==="number"?(input.validity.valid?input.valueAsNumber:null):
        type==="datetime-local"?new Date(input.value).getTime():input.value.trim();
      update(val);
    });
    return input;
  }
  function identify(host,row,rebuild,update){
    field(host,"類別","kind","select",row.kind,v=>{row.kind=v;rebuild();});
    return field(host,"資源代號","id","text",row.id,v=>{row.id=v;update();});
  }
  function warning(host){
    const out=add(host,"p",undefined,"fr-warning");
    out.setAttribute("role","status");out.hidden=true;
    return text=>{out.hidden=!text;out.textContent=text?uiText(text):"";};
  }
  // One picker per list keeps the compact editor usable with 256 stock items.
  function demands(host,rows,resources,mode,update,reset){
    const local=mode==="need",box=add(host,local?"details":"div",undefined,"fr-demand");
    const title=add(box,local?"summary":"h3",local?"本單資源":"共用需求（選填）");
    title.dataset.schedule=mode+"-list";
    const count=add(title,"span",undefined,"fr-count");
    add(box,"p",local?"調整後只用本單清單，刪光表示不需資源。":"未單獨設定需求的工單，會沿用共用需求與自動帶入的項目。");
    const list=add(box,"div",undefined,"fr-list");
    const actions=add(box,"div",undefined,"fs-row fr-actions");
    const pick=add(actions,"select");
    pick.dataset.resource="pick";pick.setAttribute("aria-label",uiText("從資源清單加入"));
    const custom=button(actions,"自訂需求",mode+"-add",()=>append("tool",""));
    if(reset)button(actions,"還原自動需求","need-reset",reset);
    const warn=warning(box);
    function refresh(){
      const used=new Set(rows.map(key)),available=new Set();
      count.textContent=String(rows.length);
      pick.replaceChildren();
      add(pick,"option","從資源清單加入").value="";
      resources.forEach((r,i)=>{
        if(!validId(r.id)||available.has(key(r)))return;
        available.add(key(r));
        if(used.has(key(r)))return;
        const opt=uiVerbatim(add(pick,"option",factoryResourceName(r.kind)+" · "+r.id));
        opt.value=String(i);
      });
      pick.disabled=rows.length>=64||pick.options.length===1;
      custom.disabled=rows.length>=64;
      let missing=0;
      rows.forEach((r,i)=>{
        const unknown=validId(r.id)&&!available.has(key(r));
        list.children[i].classList.toggle("fr-unlisted",unknown);
        if(unknown)missing++;
      });
      const problem=used.size!==rows.length?"同類資源代號不可重複。":
        rows.some(r=>!validId(r.id)||r.qty==null||r.minutes==null)?"請補齊代號、數量及時間。":
        missing?uiText("有 {n} 項尚未建檔，請到資源設定核對。",{n:missing}):"";
      count.dataset.tone=problem?"amber":"green";
      warn(problem);
    }
    const changed=()=>{refresh();update();};
    function focusRow(i){
      const target=!rows[i].id?"id":rows[i].minutes==null?"minutes":"qty";
      list.children[i].querySelector("[data-resource="+target+"]").focus();
    }
    function append(kind,id){
      if(rows.length>=64)return;
      rows.push({kind,id,qty:kind==="material"?0:1,minutes:["heat","inspect"].includes(kind)?null:0});
      draw();update();focusRow(rows.length-1);
    }
    pick.addEventListener("change",()=>{
      if(!pick.value)return;
      const r=resources[Number(pick.value)];
      if(r)append(r.kind,r.id);
    });
    function draw(){
      list.replaceChildren();
      rows.forEach((r,i)=>{
        const row=add(list,"div",undefined,"fr-item fr-need");
        row.dataset.resourceRow=mode;
        const fields=add(row,"div",undefined,"fr-pair");
        identify(fields,r,()=>{
          r.qty=r.kind==="material"?0:r.qty||1;
          r.minutes=["heat","inspect"].includes(r.kind)?r.minutes||null:0;
          draw();update();focusRow(i);
        },changed);
        const group=add(row,"div",undefined,"fr-amount");
        const time={operator:"前段 min",heat:"自然 min",inspect:"工時 min"}[r.kind];
        field(group,uiText("數量（{unit}）",{unit:unit(r.kind)}),"qty","number",r.qty,
          v=>{r.qty=v;changed();},r.kind==="material"?0:1);
        if(time)field(group,time,"minutes","number",r.minutes,v=>{r.minutes=v;changed();},
          r.kind==="operator"?0:1,525600);
        button(group,"移除",mode+"-delete",()=>{rows.splice(i,1);draw();update();},"fr-remove");
        const note={material:"填 0 依本批投料件數扣料。",operator:"填 0 表示全程，其他值為開工後的工作分鐘。",
          heat:"熱處理按連續時間計，至少 1 分鐘。",inspect:"檢驗只計工作時間，至少 1 分鐘。"}[r.kind];
        if(note)add(row,"small",note);
      });
      refresh();
    }
    draw();
    return refresh;
  }
  return {add,button,kinds,key,unit,validId,field,identify,warning,demands};
})();

function factoryResourceNeeds(host,{job,resources=[],defaults=[],change}){
  const rows=structuredClone(job.needs??defaults);
  factoryResourceFormUI.demands(host,rows,resources,"need",()=>{
    job.needs=structuredClone(rows);
    change();
  },()=>{
    delete job.needs;
    change(true);
  });
}

function factoryResourceSettings(host,{data,jobs=[],save,cancel}){
  const {add,button,kinds,key,unit,validId,field,identify,warning,demands}=factoryResourceFormUI;
  const resources=structuredClone(data.resources??[]),defaults=structuredClone(data.defaults??[]);
  host.replaceChildren();
  const panel=add(host,"div",undefined,"fr-panel");
  const head=add(panel,"div",undefined,"fs-row fr-head");
  add(head,"h3","資源與到貨");
  const total=add(head,"span",undefined,"fr-count");
  const fill=button(head,"從工單補齊","resource-fill",populate);
  const create=button(head,"新增資源","resource-add",()=>{
    if(resources.length>=256)return;
    resources.push({kind:"material",id:"",capacity:null,receipts:[]});
    draw();
    list.lastElementChild.querySelector("[data-resource=id]").focus();
  });
  const layout=add(panel,"div",undefined,"fr-layout");
  const stock=add(layout,"div",undefined,"fr-stock");
  add(stock,"p","填目前可用量。未到貨的數量另列，到貨時再增加，請勿重複計入。");
  const bulk=add(stock,"details",undefined,"fr-bulk");
  add(bulk,"summary","貼上盤點資料");
  add(bulk,"p","從試算表貼上三欄，依序為類別、資源代號、現有量。相同項目更新數量，保留原到貨資料。");
  const paste=add(bulk,"textarea");
  paste.rows=3;paste.dataset.resource="paste";
  paste.setAttribute("aria-label",uiText("貼上盤點資料"));
  paste.placeholder="material\t6061-T6\t48\ntool\tT3\t2";
  const report=warning(bulk);
  button(bulk,"套用貼上內容","resource-import",importRows);
  const list=add(stock,"div",undefined,"fr-list");
  const other=add(layout,"div",undefined,"fr-common");
  const footer=add(panel,"div",undefined,"fs-row fr-footer");
  const notify=warning(footer);
  button(footer,"取消","resource-cancel",cancel);
  button(footer,"儲存資源","resource-save",commit,"fs-primary");
  const refreshDefaults=demands(other,defaults,resources,"default",()=>status());
  function missing(){
    const unique=new Map();
    for(const rows of [defaults,...jobs.map(j=>j.needs??[])]){
      for(const r of rows)if(validId(r.id)&&Object.hasOwn(kinds,r.kind))unique.set(key(r),r);
    }
    for(const r of resources)unique.delete(key(r));
    return [...unique.values()];
  }
  function status(){
    const count=missing().length;
    total.textContent=resources.length+" / 256";
    create.disabled=resources.length>=256;
    fill.disabled=!count;
    fill.textContent=uiText("從工單補齊 {n} 項",{n:count});
    notify("");
  }
  function populate(){
    const absent=missing();
    if(resources.length+absent.length>256)return notify("資源最多 256 項。");
    const before=resources.length;
    for(const {kind,id} of absent)resources.push({kind,id,capacity:kind==="material"?0:null,receipts:[]});
    draw();
    notify("材料先列為 0，請逐項核對並填入其他資源的可用量。");
    list.children[before]?.querySelector("[data-resource=capacity]").focus();
  }
  function importRows(){
    const updates=new Map(),existing=new Map(resources.map(r=>[key(r),r]));
    if(existing.size!==resources.length)return report("同類資源代號不可重複。");
    const lines=paste.value.trim().split(/\r?\n/);
    for(const [i,line] of lines.entries()){
      if(!line.trim())continue;
      const cols=line.split(line.includes("\t")?"\t":",").map(s=>s.trim());
      if(i===0&&["類別,資源代號,現有量","kind,id,capacity"].includes(cols.join(",").toLowerCase()))continue;
      const [name,id,qty]=cols;
      const kind=Object.keys(kinds).find(k=>k===name.toLowerCase()||kinds[k][0]===name||factoryResourceName(k)===name);
      const r={kind,id,capacity:Number(qty),receipts:[]};
      if(cols.length!==3||!kind||!validId(id)||!/^\d+$/.test(qty)||r.capacity>10000000||updates.has(key(r)))
        return report(uiText("第 {n} 列無效或重複，請核對三欄內容。",{n:i+1}));
      updates.set(key(r),r);
    }
    if(!updates.size)return report("請先貼上盤點資料。");
    if(new Set([...existing.keys(),...updates.keys()]).size>256)return report("資源最多 256 項。");
    for(const [k,r] of updates){
      if(existing.has(k))existing.get(k).capacity=r.capacity;
      else resources.push(r);
    }
    paste.value="";report("");bulk.open=false;draw();
  }
  function draw(){
    list.replaceChildren();
    if(!resources.length)add(list,"p","尚無資源。可從工單補齊、貼上盤點或新增一項。","fr-empty");
    resources.forEach((r,i)=>{
      const row=add(list,"div",undefined,"fr-item fr-stock-item");
      row.dataset.resourceRow="resource";
      const line=add(row,"div",undefined,"fr-stock-fields");
      identify(line,r,()=>{
        draw();list.children[i].querySelector("[data-resource=id]").focus();
      },()=>{refreshDefaults();status();});
      field(line,uiText("現有量（{unit}）",{unit:unit(r.kind)}),"capacity","number",r.capacity,
        v=>{r.capacity=v;status();});
      const plus=button(line,"新增到貨","resource-receipt",()=>{
        r.receipts.push({at:null,qty:1});draw();
        list.children[i].querySelectorAll("[data-resource=at]")[r.receipts.length-1].focus();
      });
      plus.disabled=r.receipts.length>=32;
      button(line,"移除","resource-delete",()=>{resources.splice(i,1);draw();},"fr-remove");
      r.receipts.forEach((receipt,j)=>{
        const group=add(row,"div",undefined,"fr-arrival");
        group.dataset.resourceRow="receipt";
        field(group,"到貨時間","at","datetime-local",factoryScheduleLocal(receipt.at),
          v=>{receipt.at=v;status();});
        field(group,uiText("增加（{unit}）",{unit:unit(r.kind)}),"qty","number",receipt.qty,
          v=>{receipt.qty=v;status();},1);
        button(group,"移除到貨","resource-receipt-delete",()=>{r.receipts.splice(j,1);draw();},"fr-remove");
      });
    });
    refreshDefaults();status();
  }
  function commit(){
    const invalid=panel.querySelector("input:invalid,select:invalid");
    if(invalid){invalid.reportValidity();return;}
    for(const rows of [resources,defaults]){
      if(rows.some(r=>!validId(r.id)))return notify("請核對資源代號。");
      if(new Set(rows.map(key)).size!==rows.length)return notify("同類資源代號不可重複。");
    }
    if(resources.some(r=>r.receipts.some(a=>!Number.isSafeInteger(a.at)||a.at<=0)))
      return notify("請核對到貨時間。");
    save(structuredClone({resources,defaults}));
  }
  draw();
}
