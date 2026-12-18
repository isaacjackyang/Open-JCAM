// Exchange only explicit, numeric geometry. The native .tools.json format
// remains the lossless backup. Never evaluate expressions or vendor links.
const cutterExchange = (() => {
  const fusionTypes = {
    end_mill:"flat end mill", ball_mill:"ball end mill", bull_mill:"bull nose end mill",
    twist_drill:"drill", spot_drill:"spot drill", reamer:"reamer", face_mill:"face mill"
  };
  const columns = [
    ["type","刀型","TYPE","tool type","cutter_type","刀具類型"],
    ["unit","單位","UNIT","units"], ["slot","刀位","T","slot","number","刀號"],
    ["diameter_mm","刀徑","DC","diameter","D"], ["flute_mm","刃長","LCF","flute length"],
    ["stickout_mm","伸出量","STICKOUT","length below holder","LB","overhang"],
    ["holder_diameter_mm","刀柄外徑","HOLDER_D","holder diameter"],
    ["holder_length_mm","刀柄長度","HOLDER_L","holder length"],
    ["shank_diameter_mm","刀桿直徑","DCONMS","SFDM","shank diameter"],
    ["overall_length_mm","總長","OAL","overall length"],
    ["flutes","有效刃數","NOF","ZEFF","flutes","刃數"],
    ["corner_radius_mm","刀尖圓角","RE","corner radius"],
    ["point_angle_deg","鑽尖角","SIG","point angle"],
    ["substrate","刀具材質","BMC","material"], ["brand","廠牌","VENDOR","brand","manufacturer"],
    ["model","型號","PRODUCT-ID","model","order code","part number"],
    ["coating","塗層","COATING"], ["insert_code","刀片型號","INSERT_CODE"],
    ["insert_grade","刀片材種","INSERT_GRADE"], ["insert_edges","刀片刃口總數","INSERT_EDGES"],
    ["insert_edge","使用刃口","INSERT_EDGE"], ["collet","筒夾型號","COLLET"],
    ["v_angle_deg","V 型刀夾角","V_ANGLE"], ["tip_radius_mm","刀尖 R","TIP_R"],
    ["neck_diameter_mm","刀頸直徑","DN"], ["head_thickness_mm","刀頭厚度","HEAD_H"],
    ["collet_d","前段直徑","COLLET_D"], ["collet_l","前段長度","COLLET_L"],
    ["special.pitch_mm","螺距","TP"], ["special.width_mm","刀寬","WIDTH"],
    ["special.neck_mm","特殊刀頸直徑","NECK_D"], ["special.taper_deg","錐度","TAPER"],
    ["special.profile_radius_mm","輪廓半徑","PROFILE_R"], ["special.flank_deg","側刃角","FLANK"],
    ["holder_chamfer_mm","刀柄導角長度","CHAMFER_L"], ["holder_chamfer_angle_deg","刀柄導角角度","CHAMFER_ANGLE"]
  ];
  const blank = value => value == null || value === "";
  function label(value) {
    if (typeof value !== "string" && typeof value !== "number") throw Error(uiText("欄位應為純文字或數字。"));
    return String(value).trim();
  }
  function normalize(s) { return label(s).toLowerCase().replace(/[\s_-]/g,""); }
  function mmFactor(unit) {
    const key=normalize(unit || "");
    if (["mm","millimeters","millimeter","毫米","公釐"].includes(key)) return 1;
    if (["in","inches","inch","英吋"].includes(key)) return 25.4;
    throw Error(uiText("缺少單位或單位不明。"));
  }
  function number(value, field) {
    if (!blank(value) && /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i.test(label(value)) && Number.isFinite(+value))
      return +value;
    throw Error(uiText("缺少或無效的數值 · {field}",{field}));
  }
  const scale = (v,f,key)=>Number((number(v,key)*f).toPrecision(14));

  // Quoted newlines, escaped quotes, UTF-8 BOM and common spreadsheet delimiters.
  function parseCSV(raw) {
    raw=raw.replace(/^\uFEFF/,"").replace(/\r\n?/g,"\n");
    let quoted=false, closed=false, value="", row=[], records=[];
    const counts=new Map([[",",0],[";",0],["\t",0]]);
    for (const c of raw) {
      if(c==='"')quoted=!quoted;
      if(!quoted && c==="\n")break;
      if(!quoted && counts.has(c))counts.set(c,counts.get(c)+1);
    }
    quoted=false;
    const delim=[...counts].sort((a,b)=>b[1]-a[1])[0][0];
    const bad=()=>Error(uiText("CSV 格式錯誤，請檢查引號、欄數與標題。"));
    for(let i=0;i<=raw.length;i++){
      const c=raw[i]??"\n";
      if(quoted){
        if(c==='"' && raw[i+1]==='"'){value+='"';i++;}
        else if(c==='"'){quoted=false;closed=true;}
        else value+=c;
      } else if(c===delim || c==="\n"){
        row.push(value.trim()); value="";closed=false;
        if(row.length>128)throw bad();
        if(c==="\n"){
          if(row.some(Boolean))records.push(row);
          row=[];
        }
      } else if(c==='"' && !closed && value==="")quoted=true;
      else if(closed || c==='"')throw bad();
      else value+=c;
    }
    const headers=records.shift();
    if(quoted || !headers?.every(Boolean) || new Set(headers.map(normalize)).size!==headers.length)throw bad();
    return {headers,records};
  }
  function read(raw,json) {
    let result;
    if(json){
      const data=JSON.parse(raw.replace(/^\uFEFF/,""));
      if(!Array.isArray(data?.data))throw Error(uiText("請選擇 Fusion 刀庫 JSON 或刀具 CSV。"));
      result={records:data.data};
    } else result=parseCSV(raw);
    if(!result.records.length || result.records.length>4096)throw Error(uiText("每次請匯入 1 至 4096 筆刀具。"));
    return result;
  }
  function fusionRecord(t, notes) {
    const g=t?.geometry;
    if(!g || !Object.values(fusionTypes).includes(t.type))throw Error(uiText("不支援的刀型或幾何。"));
    if(g.HAND===false || t.shaft?.segments?.length || t["post-process"]?.["manual-tool-change"])
      throw Error(uiText("左旋、手動換刀或自訂刀桿無法自動轉換。"));
    const out={unit:t.unit,type:t.type,diameter_mm:g.DC,flute_mm:g.LCF,stickout_mm:g.LB,
      overall_length_mm:g.OAL,flutes:g.NOF,shank_diameter_mm:g.SFDM,corner_radius_mm:g.RE,
      point_angle_deg:g.SIG,brand:t.vendor,model:t["product-id"],substrate:t.BMC,slot:t["post-process"]?.number};
    if(t["start-values"]?.presets?.length)notes.push(uiText("未匯入切削配方"));
    const segments=t.holder?.segments;
    if(segments!=null && !Array.isArray(segments))throw Error(uiText("刀柄分段格式錯誤。"));
    if(segments?.length){
      // Holder units are independent of cutter units. Keep each source
      // dimension in its own unit until its single conversion to mm.
      out.holder_factor=mmFactor(t.holder.unit??t.unit);
      const sections=segments.map(s=>{
        const dims=["height","lower-diameter","upper-diameter"].map(k=>number(s[k],k));
        if(dims.some(d=>d<=0))throw Error(uiText("刀柄分段格式錯誤。"));
        return dims;
      });
      out.holder_length_mm=sections.reduce((sum,s)=>sum+s[0],0);
      out.holder_diameter_mm=sections.reduce((d,[,a,b])=>Math.max(d,a,b),0);
      const straight=sections.every(([,a,b])=>a===b);
      if(straight && sections.length===2 && sections[0][1]<sections[1][1]){
        out.collet_d=sections[0][1];out.collet_l=sections[0][0];
      } else if(!straight || sections.length>1)notes.push(uiText("刀柄以最大外徑包絡"));
    }
    return out;
  }
  function typeOf(value) {
    const name=normalize(value || "");
    const aliases={end_mill:"flat",ball_mill:"ball",bull_mill:"bull",v_mill:"v",twist_drill:"drill"};
    const type=Object.keys(CAM_CUTTERS).find(k=>[k,CAM_CUTTERS[k].title,CAM_CUTTERS[k].en,aliases[k],
      aliases[k]&&treeToolRoles[aliases[k]],fusionTypes[k],uiText(CAM_CUTTERS[k].title)]
      .some(v=>v && normalize(v)===name));
    if(!type)throw Error(uiText("不支援的刀型或幾何。"));
    return type;
  }
  function convert(record, options, notes) {
    const type=typeOf(record.type || options.type), role=CAM_CUTTERS[type].role;
    const factor=mmFactor(record.unit || options.unit);
    const t={role,cutter_type:type};
    for(const [key,name] of columns){
      const input=record[key];
      if(["type","unit","slot"].includes(key))continue;
      if(blank(input)){
        if(["diameter_mm","flute_mm","stickout_mm","holder_diameter_mm","holder_length_mm"].includes(key)){
          t[key]=number(options[key],name);
          notes.push(uiText("補用{field}",{field:uiText(name)}));
        }
      } else if(["brand","model","coating","insert_code","insert_grade","collet"].includes(key))t[key]=label(input);
      else if(key==="substrate"){
        const material=normalize(input);
        if(["carbide","硬質合金","硬質合金鋼"].includes(material))t.substrate="carbide";
        else if(["hss","高速鋼"].includes(material))t.substrate="hss";
        else notes.push(uiText("材質未對應，請核對"));
      } else {
        const scaled=key.endsWith("_mm") || key.startsWith("collet_");
        const holder=key.startsWith("holder_") || key.startsWith("collet_");
        const v=scale(input,scaled?(holder?record.holder_factor??factor:factor):1,name);
        if(key==="corner_radius_mm" && role!=="bull"){
          if(v===0 || (role==="ball" && Math.abs(2*v-t.diameter_mm)<1e-7))continue;
          throw Error(uiText("刀尖圓角與刀型不符。"));
        }
        if(key.startsWith("special."))(t.special??={})[key.slice(8)]=v;
        else t[key]=v;
      }
    }
    if("collet_d" in t || "collet_l" in t){
      t.holder_front_step={diameter_mm:t.collet_d,length_mm:t.collet_l};
      delete t.collet_d; delete t.collet_l;
    }
    if(!t.flutes || !t.substrate)notes.push(uiText("請核對刃數及材質"));
    return t;
  }
  function prepare(source, options, part) {
    const slots=new Set(), ids=new Set(), max=toolCapacity(part);
    for(const t of part.tools){
      ids.add(t.id);
      for(let i=0;i<(t.occupied_slots??1);i++)slots.add(t.slot+i);
    }
    return source.records.map((raw,index)=>{
      const notes=[], item={index,notes};
      const sourceType=source.headers?raw[options.mapping.type]:raw?.type;
      if(typeof sourceType==="string")item.sourceType=sourceType.slice(0,80);
      try {
        if(source.headers && source.headers.length!==raw.length)throw Error(uiText("欄數與標題不符。"));
        const row=source.headers ?
          Object.fromEntries(Object.entries(options.mapping).map(([k,i])=>[k,raw[i]])) :
          fusionRecord(raw,notes);
        const t=convert(row,source.headers?options:{...options,unit:null},notes);
        if(isLathe(part.machine.model) || ["turn","live_axial","live_radial"].includes(t.role))
          throw Error(uiText("此處只交換銑床刀具。"));
        const slotValue=typeof row.slot==="string"?row.slot.replace(/^T(?=\d+$)/i,""):row.slot;
        const requested=blank(slotValue)?0:number(slotValue,"T");
        if(!Number.isInteger(requested)||requested<0)throw Error(uiText("刀位須為非負整數。"));
        let slot=requested;
        if(slot>max || slots.has(slot)){
          if(!options.renumber)throw Error(uiText("T{n} 已占用或超出容量。",{n:slot}));
          slot=0;
        }
        if(!slot){
          for(slot=1;slot<=max && slots.has(slot);slot++);
          if(slot>max)throw Error(uiText("沒有空刀位。"));
          notes.push(requested?"T"+requested+" → T"+slot:uiText("已分配刀位"));
        }
        t.slot=slot;
        t.id="T"+slot;
        for(let i=2;ids.has(t.id);i++)t.id="T"+slot+"_"+i;
        checkToolLibrary([t]);
        if(!options.skip.has(index)){ids.add(t.id);slots.add(slot);}
        item.tool=t;
      }catch(e){item.error=e.message;}
      return item;
    });
  }

  function encode(t,json,notes){
    const type=t.cutter_type??({flat:"end_mill",bull:"bull_mill",ball:"ball_mill",drill:"twist_drill",t_slot:"t_slot",v:"v_mill"})[t.role];
    if(!type || ["turn","live_axial","live_radial"].includes(t.role) || t.cutting_sections || t.thread_mill_sections ||
      t.handedness==="left" || (json&&!Object.hasOwn(fusionTypes,type)))throw Error(uiText("不支援的刀型或幾何。"));
    if(!t.cutter_type && t.role==="drill")notes.push(uiText("一般鑽刀按麻花鑽匯出"));
    if(!json){
      const row={...t,type,unit:"mm",collet_d:t.holder_front_step?.diameter_mm,collet_l:t.holder_front_step?.length_mm};
      return columns.map(([key])=>key.startsWith("special.")?t.special?.[key.slice(8)]:row[key]);
    }
    const dia=t.diameter_mm,h=t.holder_front_step;
    const shape=(d,height)=>({"height":height,"lower-diameter":d,"upper-diameter":d});
    const segments=h?[shape(h.diameter_mm,h.length_mm)]:[];
    segments.push(shape(t.holder_diameter_mm,t.holder_length_mm-(h?.length_mm??0)));
    if(t.holder_chamfer_mm)notes.push(uiText("刀柄導角取外徑包絡"));
    if(!t.overall_length_mm)notes.push(uiText("缺少總長，已省略 OAL"));
    const geometry={CSP:false,HAND:true,DC:dia,LB:t.stickout_mm,LCF:t.flute_mm,NOF:t.flutes,
      OAL:t.overall_length_mm,SFDM:t.shank_diameter_mm??dia,"shoulder-length":t.flute_mm,
      RE:t.corner_radius_mm,SIG:t.point_angle_deg};
    if(!t.shank_diameter_mm)notes.push(uiText("刀桿以刀徑表示"));
    if(!t.flutes || !t.substrate)notes.push(uiText("請核對刃數及材質"));
    return {guid:crypto.randomUUID(),type:fusionTypes[type],unit:"millimeters",geometry,
      BMC:t.substrate??"unspecified",description:t.id,vendor:t.brand??"","product-id":t.model??"",
      "post-process":{number:t.slot,"diameter-offset":t.slot,"length-offset":t.offset??t.slot,
        "break-control":false,"manual-tool-change":false,live:true,turret:0,comment:""},
      holder:{guid:crypto.randomUUID(),unit:"millimeters",type:"holder",segments,description:"",vendor:"","product-id":""}};
  }
  function csvValue(value){
    let s=String(value??"");
    // Spreadsheet consumers may interpret cells as commands even inside quotes.
    if(/^[\s\u0000-\u001f]*[=+@-]/.test(s))s="'"+s;
    return '"'+s.replaceAll('"','""')+'"';
  }
  function render(data,json){
    if(json)return JSON.stringify({version:25,data},null,2)+"\n";
    return "\uFEFF"+[columns.map(c=>c[2]),...data].map(row=>row.map(csvValue).join(",")).join("\r\n")+"\r\n";
  }
  function findColumn(headers,[key,title,...aliases]){
    const possible=[key,title,...aliases].map(normalize);
    return headers.findIndex(h=>possible.includes(normalize(h)));
  }
  return {columns,read,prepare,encode,render,findColumn};
})();

function toolExchangeControls(host,part,commit){
  if(isLathe(part.machine.model))return;
  projectButton(host,"刀庫交換",()=>{
    const dialog=el("dialog",undefined,"tool-exchange"), mode=el("select"), file=el("input");
    dialog.setAttribute("aria-label","刀庫交換");
    const controls=el("div",undefined,"exchange-tools"), extras=el("div",undefined,"exchange-grid");
    const mapping=el("details"), mapFields=el("div",undefined,"exchange-grid");
    const tableBox=el("div",undefined,"exchange-list"), status=el("p",undefined,"exchange-status");
    status.setAttribute("role","status");
    const actions=el("div",undefined,"exchange-tools"), skip=new Set();
    const fields={}, map=new Map();
    let source, items=[], ticket=0, saving=false;
    function field(group,title,element){
      const label=el("label",title);
      element.setAttribute("aria-label",title);
      label.append(element);group.append(label);return element;
    }
    choices(mode,{import:"匯入廠商刀庫",fusion:"匯出 Fusion JSON",csv:"匯出刀具 CSV"},"import");
    field(controls,"交換方式",mode);
    file.type="file";file.accept=".json,.csv,.tsv";
    const picker=field(controls,"刀庫檔案",file).parentElement;
    const policy=field(extras,"刀位衝突",el("select"));
    choices(policy,{skip:"略過衝突刀位",auto:"改用空刀位"},"skip");
    const unit=field(extras,"CSV 缺少單位",el("select"));
    choices(unit,{"":"請選擇",mm:"mm",in:"in"},"");
    const type=field(extras,"CSV 缺少刀型",el("select"));
    choices(type,{"":"請選擇",...Object.fromEntries(Object.entries(CAM_CUTTERS)
      .filter(([,c])=>!["turn","live_axial","live_radial"].includes(c.role)).map(([k,c])=>[k,c.title]))},"");
    for(const [key,title] of [["stickout_mm","缺少伸出量 (mm)"],["holder_diameter_mm","缺少刀柄外徑 (mm)"],["holder_length_mm","缺少刀柄長度 (mm)"]]){
      const input=field(extras,title,el("input"));
      input.type="number";input.min=.01;input.step="any";input.placeholder="按實測補填";
      fields[key]=input;
    }
    mapping.append(el("summary","CSV 欄位對應"),mapFields);
    const info=el("p",undefined,"exchange-info");
    dialog.append(el("h2","刀庫交換"),controls,info,extras,mapping,tableBox,status,actions);
    const cancel=projectButton(actions,"取消",()=>dialog.close());
    const apply=projectButton(actions,"合併刀具",submit);
    apply.classList.add("primary");
    function clearFile(){
      source=null;items=[];skip.clear();map.clear();mapping.open=false;
      for(const field of Object.values(fields))field.value="";
      unit.value=type.value="";policy.value="skip";
      preview();
    }
    function reset(){
      ++ticket;file.value="";clearFile();
    }
    function mapHeaders(headers){
      map.clear();mapFields.replaceChildren();
      for(const col of cutterExchange.columns){
        const select=field(mapFields,col[1]+" · "+col[2],el("select"));
        const empty=el("option","不對應");empty.value="";select.append(empty);
        headers.forEach((h,i)=>{const o=uiVerbatim(el("option",h));o.value=String(i);select.append(o);});
        const i=cutterExchange.findColumn(headers,col);
        select.value=i<0?"":String(i);
        map.set(col[0],select);
      }
    }
    file.onchange=async()=>{
      const current=++ticket, picked=file.files[0];
      clearFile();
      if(!picked)return;
      try{
        if(picked.size>5*1024*1024)throw Error(uiText("刀庫檔案上限為 5 MB。"));
        const raw=new TextDecoder("utf-8",{fatal:true}).decode(await picked.arrayBuffer());
        if(ticket!==current || !dialog.isConnected)return;
        source=cutterExchange.read(raw,/\.json$/i.test(picked.name));
        if(source.headers)mapHeaders(source.headers);
        preview();
      }catch(e){if(ticket===current)failure(e);}
    };
    function failure(e){status.textContent=e.message; status.classList.add("error");apply.disabled=true;}
    function preview(){
      const importing=mode.value==="import", csv=!!source?.headers;
      apply.disabled=true;apply.textContent=importing?"合併刀具":"下載刀庫";
      picker.hidden=!importing; extras.hidden=!importing||!source; mapping.hidden=!csv;
      unit.parentElement.hidden=type.parentElement.hidden=!csv;
      status.classList.remove("error"); status.textContent="";tableBox.replaceChildren();
      info.textContent=importing?
        "選擇 Fusion 刀庫 JSON 或 UTF-8 廠商 CSV。只新增已勾選的刀具，保留現有刀具及工序。請核對毫米尺寸。":
        "交換刀具尺寸及型錄資料。壽命、配方、機台補正及特殊剖面請另存專案刀庫。";
      if(importing && !source)return;
      try{
        const mapping=Object.fromEntries([...map].filter(([,c])=>c.value!=="").map(([key,c])=>[key,Number(c.value)]));
        if(new Set(Object.values(mapping)).size!==Object.keys(mapping).length)throw Error(uiText("同一欄不可重複對應。"));
        if(csv){
          const unused=source.headers.filter((_,i)=>!Object.values(mapping).includes(i));
          if(unused.length)info.textContent+=" "+uiText("未對應欄位 · {list}",{list:unused.join(", ")});
        }
        const options={mapping,skip,type:type.value,unit:unit.value,renumber:policy.value==="auto"};
        for(const [key,input] of Object.entries(fields))options[key]=input.value;
        items=importing?cutterExchange.prepare(source,options,part):part.tools.map((tool,index)=>{
          const item={tool,index,notes:[]};
          try{item.data=cutterExchange.encode(tool,mode.value==="fusion",item.notes);}
          catch(e){item.error=e.message;}
          return item;
        });
        const table=el("table"), header=table.createTHead().insertRow(), body=table.createTBody();
        const all=el("input");all.type="checkbox";all.setAttribute("aria-label","全選可用刀具");
        const th=el("th");th.append(all);header.append(th);
        for(const h of ["序號","刀位","刀型","廠牌／型號","刀徑","刃長","伸出量","刀柄 Ø × L","核對事項"])header.append(el("th",h));
        let rejected=0;
        for(const {index,tool:t,sourceType,notes,error} of items){
          const row=body.insertRow(), use=el("input");
          use.type="checkbox";use.disabled=!!error;use.checked=!error&&!skip.has(index);
          use.setAttribute("aria-label",uiText("選取第 {n} 筆",{n:index+1}));
          use.onchange=()=>{use.checked?skip.delete(index):skip.add(index);preview();};
          row.insertCell().append(use);
          if(error){rejected++;row.classList.add("rejected");}
          for(const v of [index+1,t?"T"+t.slot:"—",t?cutterName(t):sourceType,[t?.brand,t?.model].filter(Boolean).join(" ")||"—",
            t?.diameter_mm,t?.flute_mm,t?.stickout_mm,t?t.holder_diameter_mm+" × "+t.holder_length_mm:"—",
            error||notes.join(" · ")||"✓"])uiVerbatim(row.insertCell()).textContent=v??"—";
        }
        const count=selected().length;
        all.checked=count>0&&count===items.length-rejected;
        all.indeterminate=count>0&&!all.checked;
        all.onchange=()=>{skip.clear();if(!all.checked)items.forEach(i=>skip.add(i.index));preview();};
        tableBox.append(table);
        status.textContent=uiText("共 {n} 筆 · 已選 {count} 筆 · 無法使用 {bad} 筆",{n:items.length,count,bad:rejected});
        apply.disabled=count===0;
      }catch(e){failure(e);}
    }
    function selected(){return items.filter(i=>!i.error&&!skip.has(i.index));}
    async function submit(){
      if(saving || apply.disabled)return;
      const entries=selected();
      if(mode.value!=="import"){
        const json=mode.value==="fusion";
        downloadText(json?"Open-JCAM.fusion.json":"Open-JCAM.csv",cutterExchange.render(entries.map(i=>i.data),json),
          json?"application/json":"text/csv;charset=utf-8");
        return;
      }
      try{
        const tools=[...part.tools,...entries.map(i=>i.tool)];
        checkToolLibrary(tools);
        saving=true;apply.disabled=cancel.disabled=mode.disabled=file.disabled=true;
        extras.inert=mapping.inert=tableBox.inert=true;
        await commit(tools);
        dialog.close();
      }catch(e){
        failure(e); apply.disabled=false;
      }finally{
        saving=false;cancel.disabled=mode.disabled=file.disabled=false;
        extras.inert=mapping.inert=tableBox.inert=false;
      }
    }
    mode.onchange=reset;extras.oninput=preview;mapping.onchange=preview;
    dialog.oncancel=e=>{if(saving)e.preventDefault();};
    dialog.onclose=()=>dialog.remove();
    host.append(dialog);reset(); dialog.showModal();
  });
}
