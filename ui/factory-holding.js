// Geometry screen only. No grip force, deflection or machine clearance
// can be certified from a stock envelope and the vise dimensions.
const factoryViseKey="open-jcam.factory.vise.v1";
function factoryViseDefaults(){
  return {jawHeight:40,jawWidth:125,opening:150,pairs:"",assumed:true};
}
// Equipment v1 keeps dimensions only. Identify a catalog model only while
// both its normal (inner) jaws and its guard still match the catalog.
function factoryVisePreset(vise,guard){
  if(vise.assumed||guard?.jaw_type!=="hard")return;
  return CAM_VISES.find(({mm})=>vise.jawWidth===mm.C&&vise.jawHeight===mm.M&&vise.opening===mm.O&&
    guard.jaw_depth_mm===mm.J&&guard.base_thickness_mm===mm.H);
}
function factoryViseGuard({mm}){
  return {jaw_type:"hard",jaw_depth_mm:mm.J,base_thickness_mm:mm.H};
}
function factorySelectVise(vise,guard,preset){
  const {C,M,O}=preset.mm;
  Object.assign(vise,{jawWidth:C,jawHeight:M,opening:O,assumed:false});
  Object.assign(guard,factoryViseGuard(preset));
}
function factoryVise(guard){
  try{
    const saved=JSON.parse(localStorage.getItem(factoryViseKey));
    if(saved&&["jawHeight","jawWidth","opening"].every(k=>Number.isFinite(saved[k])&&saved[k]>0)){
      const {jawHeight,jawWidth,opening,pairs,viseId}=saved;
      const vise={jawHeight,jawWidth,opening,pairs:typeof pairs==="string"?pairs:"",assumed:false};
      const preset=viseId&&CAM_VISES.find(p=>p.id===viseId);
      if(guard&&preset&&factoryVisePreset(vise,factoryViseGuard(preset))===preset)
        factorySelectVise(vise,guard,preset);
      return vise;
    }
  }catch{}
  return factoryViseDefaults();
}
function factoryHolding(blank,scan,vise,selected="",guard){
  const {width:x,height:y,thickness:t,allowance:a}=blank;
  const {jawWidth,jawHeight,opening,pairs,assumed}=vise;
  if(![x,y,t,a,jawWidth,jawHeight,opening].every(v=>Number.isFinite(v)&&v>0))
    return {issue:"請填寫有效的餘量與虎鉗尺寸。"};
  if(y+2*a>opening)return {issue:"虎鉗開口不足，請改用其他治具。"};
  // The trial target is editable. Both cuts must clear the gripped band.
  const target=blank.manualGrip??Math.min(3,Math.floor((t+2*a)*2)/10);
  const ideal=Math.floor(Math.min(x,jawWidth));
  const holes=scan.setups.flatMap(s=>s.holes.filter(h=>h.through));
  const reason=([l,w,h])=>{
    const g=jawHeight-h;
    if(![l,w,h].every(v=>Number.isFinite(v)&&v>0))return "尺寸無效";
    if(l>ideal||l<x*.6)return "長度超出支撐範圍";
    if(w*2>=y)return "墊塊過寬，兩支會相碰";
    if(g<=0||t+a<=2*g+2.2||g-a+1.2<=0)return "夾高與翻面加工深度不合";
    if(blank.manualGrip!=null&&Math.abs(g-target)>1e-6)return "不符指定夾持高度";
    // Both ±Y rails. Allow one extra mm radially for a provisional
    // breakthrough envelope, then require fixture review for actual tools.
    for(const q of holes){
      const dx=Math.max(0,Math.abs(q.x-x/2)-l/2);
      const dy=Math.max(0,Math.min(q.y,y-q.y)-w);
      if(Math.hypot(dx,dy)<=(q.bore??q.dia)/2+1)return "通孔避空不足";
    }
    return "";
  };
  const stock=!!pairs?.trim();
  const theoretical=[5,4,3,2].map(w=>[ideal,w,+(jawHeight-target).toFixed(4)]);
  const candidates=stock?pairs.split(/[,，\n]/).map(pair=>pair.trim().split(/\s*[x×*]\s*/i).map(Number)):theoretical;
  const rejected=[],valid=new Map();
  for(const pair of candidates){
    const issue=pair.length===3?reason(pair):"尺寸無效";
    if(issue)rejected.push({pair,issue});
    else valid.set(pair.join("x"),pair);
  }
  const choices=[...valid.values()].sort((a,b)=>
    Math.abs(jawHeight-a[2]-target)-Math.abs(jawHeight-b[2]-target)||b[0]-a[0]||b[1]-a[1]);
  const inventory=stock?{choices,rejected}:null;
  // Never silently substitute a theoretical pair for a missing stock item.
  if(!choices.length)return {inventory,suggest:stock&&theoretical.find(p=>!reason(p)),
    issue:"夾持區、通孔避空或墊塊尺寸不合，請更換治具或核對可用尺寸。"};
  if(selected&&!valid.has(selected))return {inventory,issue:"指定墊塊已不適用，請重新選擇。"};
  const [length,width,height]=selected?valid.get(selected):choices[0];
  const preset=factoryVisePreset(vise,guard);
  return {inventory,support:{assumed,jawHeight,jawWidth,opening,length,width,height,grip:+(jawHeight-height).toFixed(4),stock,clear:true,
    ...(preset?{viseId:preset.id}:{})}};
}
function factoryStockSource(state){
  const {blank,source,cad}=state;
  if(!blank.kind)throw Error("請先選擇素材。");
  if(blank.kind==="box"&&!blank.support)throw Error(state.holdingIssue);
  if(["casting","forging","precut","other"].includes(blank.kind)&&!blank.data)throw Error("請載入已對位的素材模型。");
  const ready=factoryPrepareBlank(source,cad,blank);
  state.stockWarnings=ready.warnings;
  return ready.source;
}
