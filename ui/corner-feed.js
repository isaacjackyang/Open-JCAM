// An absent corner_slowdown is the original feed schedule. Existing jobs and
// enabled drafts each retain their own numeric settings and unfinished input.
const cornerFeedDefaults=Object.freeze({angle_deg:30,min_feed_percent:50,distance_mm:1});
const cornerFeedFields=[
  ["angle_deg","轉向門檻 (°)",1,180],
  ["min_feed_percent","最低進給比例 (%)",1,99],
  ["distance_mm","單側緩衝距離 (mm)",0.01,1000]
];
const cornerFeedNumber=n=>String(+n.toFixed(4));

function cornerFeedControls(host,initial,onChange,options={}) {
  const raw=options.raw??new Map(), errors=options.errors??new Map();
  const element=el("div",undefined,"corner-feed"), toggle=el("label",undefined,"corner-toggle");
  const enabled=el("input"), body=el("div",undefined,"corner-body");
  enabled.type="checkbox";enabled.dataset.param="corner_slowdown";
  enabled.setAttribute("aria-label","轉角自動減速");
  toggle.append(enabled,el("span","轉角自動減速"));
  element.append(toggle,body);
  host.append(element);
  const fields=cornerFeedFields.map(([key,title,min,max])=>{
    const row=el("label",undefined,"corner-parameter"), input=el("input"), error=el("small");
    input.type="number";input.min=min;input.max=max;input.step="any";input.required=true;
    input.dataset.param="corner_slowdown."+key;
    input.setAttribute("aria-label",title);
    row.append(el("span",title),input,error);
    body.append(row);
    return {key,title,input,error};
  });
  const caption=el("p",undefined,"corner-example"), guide=el("p",undefined,"corner-note");
  const preview=el("div",undefined,"corner-example-box"), bars=el("span",undefined,"corner-profile");
  bars.setAttribute("aria-hidden","true");
  caption.setAttribute("aria-live","polite");
  for(let i=0;i<10;i++)bars.append(el("i"));
  preview.append(bars,caption);
  body.append(preview,guide);
  let values;
  function refresh() {
    if(!enabled.checked)return;
    const failed=fields.some(({input})=>errors.has(input.dataset.param));
    preview.hidden=guide.hidden=failed;
    if(failed)return;
    const {angle_deg:threshold,min_feed_percent:percent,distance_mm:distance}=values;
    const angle=Math.max(90,threshold), rate=options.feed?.();
    const nominal=Number.isFinite(rate) && rate>0 ? rate : 100;
    const format=cornerFeedNumber;
    const example=uiText("{angle}° 示意 · {start} → {min} {unit}",{
      angle:format(angle),start:format(nominal),min:format(nominal*percent/100),unit:nominal===rate?"mm/min":"%"
    });
    caption.textContent=threshold>=90 ? example : uiText("{angle}° 保留 {percent}% · {example}",{
      angle:format(threshold),percent:format(100-(100-percent)*threshold/90),example
    });
    // Isolated 90° (or sharper) corner. Four steps on either side.
    for(let i=0;i<10;i++) {
      const x=Math.floor(Math.abs(i-4.5))/4;
      const height=percent+(100-percent)*x*x*(3-2*x);
      bars.children[i].style.height=height+"%";
    }
    guide.textContent=uiText("依 XYZ 轉向角調整切削進給，直行 0°、折返 180°。沿刀路前後各 {distance} mm 分段調速，進退刀不變。",{distance:format(distance)});
  }
  function update(notify) {
    body.hidden=!enabled.checked;
    let message=null;
    for(const {key,title,input,error} of fields) {
      const path=input.dataset.param;
      input.disabled=!enabled.checked;
      const invalid=enabled.checked && !input.validity.valid;
      input.setAttribute("aria-invalid",String(invalid));
      if(invalid) {
        raw.set(path,input.value);
        error.textContent=uiText("請輸入 {min} 至 {max} 之間的數值。",{min:input.min,max:input.max});
        errors.set(path,uiText(title)+" · "+error.textContent);
        message??=errors.get(path);
      } else {
        error.textContent="";
        errors.delete(path);
        if(enabled.checked) {
          values[key]=input.valueAsNumber;
          raw.delete(path);
        }
      }
    }
    refresh();
    if(notify)onChange(enabled.checked ? {...values} : undefined,message);
  }
  function load(config,backup) {
    values={...cornerFeedDefaults,...(config??backup)};
    enabled.checked=!!config;
    for(const {key,input} of fields)input.value=raw.get(input.dataset.param)??values[key];
    update(false);
  }
  for(const {input} of fields)input.oninput=()=>update(true);
  enabled.onchange=()=>update(true);
  load(initial,options.backup);
  return {element,refresh,reset(){
    for(const {input} of fields)raw.delete(input.dataset.param);
    load(initial);
  }};
}

function cornerFeedReport(host,report) {
  if(!report)return;
  const {corners,slowed_segments:segments,nominal_feed_mm_min:nominal,min_feed_mm_min:minimum}=report;
  const box=el("p",undefined,"corner-report");
  box.textContent=corners ? uiText("{corners} 處轉角 · {segments} 段減速 · {nominal} → 最低 {min} mm/min",{
    corners,segments,nominal:cornerFeedNumber(nominal),min:cornerFeedNumber(minimum)
  }) : uiText("沒有符合門檻的轉角，切削進給不變。");
  host.append(box);
}
function activeCornerFeed(item,op) {
  return supportsCornerSlowdown(item.job.method,op) ? item.cornerSlowdown : null;
}

function toolpathCornerFeed(host,{item,op},dirty,feed) {
  if(!supportsCornerSlowdown(item.job.method,op)) {
    if(item.cornerSlowdown)host.append(el("p","目前工法不支援轉角減速，套用後將移除此設定。","link-warning"));
    return;
  }
  return cornerFeedControls(host,item.cornerSlowdown,value=>{
    if(!value)item.cornerBackup=item.cornerSlowdown;
    item.cornerSlowdown=value??null;
    dirty();
  },{raw:rawInputsFor(item),errors:item.errors,backup:item.cornerBackup,feed});
}

// Plot the feed that was actually posted on each linear cut. The two jobs
// share scales even when the scheduler subdivides one of their paths.
function drawCornerFeeds(plots,name) {
  let extent=0,peak=0;
  function segments({moves,nominal},visit) {
    let distance=0;
    for(let i=1;i<moves.length;i++) {
      const move=moves[i];
      if(move.kind!=="cut" || move.arc_end || move.arc_tolerance_mm ||
         (move.segment_role && move.segment_role!=="corner"))continue;
      const a=moves[i-1].xyz,b=move.xyz;
      const end=distance+Math.hypot(b[0]-a[0],b[1]-a[1],b[2]-a[2]);
      if(end>distance)visit(distance,end,move.feed_mm_min??nominal);
      distance=end;
    }
  }
  for(const plot of plots)segments(plot,(_,end,rate)=>{
    extent=Math.max(extent,end);peak=Math.max(peak,rate);
  });
  for(const plot of plots) {
    const {canvas,title}=plot, ctx=canvas.getContext("2d");
    canvas.setAttribute("aria-label",uiText(title)+" · "+name);
    ctx.fillStyle="#17262c";ctx.fillRect(0,0,520,240);
    ctx.strokeStyle="#36505b";ctx.lineWidth=1;ctx.beginPath();
    for(let j=0;j<=4;j++){ctx.moveTo(22,42+40*j);ctx.lineTo(498,42+40*j);}
    ctx.stroke();
    let drawn=false;
    ctx.strokeStyle="#75e0c8";ctx.lineWidth=3;ctx.beginPath();
    segments(plot,(start,end,rate)=>{
      const y=202-rate*160/peak,x=22+476*start/extent;
      if(!drawn)ctx.moveTo(x,y);else ctx.lineTo(x,y);
      ctx.lineTo(22+476*end/extent,y);
      drawn=true;
    });
    ctx.stroke();
    ctx.font="21px sans-serif";ctx.fillStyle="#e2f0f2";
    if(!drawn) {ctx.fillText(uiText("無一般切削線段"),22,125);continue;}
    ctx.fillText(cornerFeedNumber(peak)+" mm/min",22,29);
    ctx.fillText("0",22,230);
    ctx.textAlign="right";
    ctx.fillText(cornerFeedNumber(extent)+" mm",498,230);
    ctx.textAlign="start";
  }
}
