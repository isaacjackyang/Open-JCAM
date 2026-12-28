// Geometry screen only. No grip force, deflection or machine clearance
// can be certified from a stock envelope and the vise dimensions.
function factoryVise(){
  try{
    const saved=JSON.parse(localStorage.getItem("open-jcam.factory.vise.v1"));
    if(saved&&["jawHeight","jawWidth","opening"].every(k=>Number.isFinite(saved[k])&&saved[k]>0))
      return {...saved,assumed:false};
  }catch{}
  return {jawHeight:40,jawWidth:125,opening:150,pairs:"",assumed:true};
}
function factoryHolding(blank,scan,vise){
  const {width:x,height:y,thickness:t,allowance:a}=blank;
  const {jawWidth,jawHeight,opening,pairs,assumed}=vise;
  if(![x,y,t,a,jawWidth,jawHeight,opening].every(v=>Number.isFinite(v)&&v>0))
    return {issue:"請填寫有效的餘量與虎鉗尺寸。"};
  if(y+2*a>opening)return {issue:"虎鉗開口不足，請改用其他治具。"};
  // The trial target is editable. Both cuts must clear the gripped band.
  const target=blank.manualGrip??Math.min(3,Math.floor((t+2*a)*2)/10);
  const ideal=Math.floor(Math.min(x,jawWidth));
  const holes=scan.setups.flatMap(s=>s.holes.filter(h=>h.through));
  const fits=([l,w,h])=>{
    const g=jawHeight-h;
    if(![l,w,h,g].every(v=>Number.isFinite(v)&&v>0)||l>ideal||l<x*.6||w*2>=y||
        t+a<=2*g+2.2||g-a+1.2<=0||(blank.manualGrip!=null&&Math.abs(g-target)>1e-6))return false;
    // Both ±Y rails. Allow one extra mm radially for a provisional
    // breakthrough envelope, then require fixture review for actual tools.
    for(const q of holes){
      const dx=Math.max(0,Math.abs(q.x-x/2)-l/2);
      const dy=Math.max(0,Math.min(q.y,y-q.y)-w);
      if(Math.hypot(dx,dy)<=(q.bore??q.dia)/2+1)return false;
    }
    return true;
  };
  const stock=!!pairs?.trim();
  const candidates=stock?pairs.split(/[,，\n]/).map(pair=>pair.trim().split(/\s*[x×*]\s*/i).map(Number)):
    [5,4,3,2].map(w=>[ideal,w,+(jawHeight-target).toFixed(4)]);
  const choices=candidates.filter(v=>v.length===3&&fits(v)).sort((a,b)=>
    Math.abs(jawHeight-a[2]-target)-Math.abs(jawHeight-b[2]-target)||b[0]-a[0]||b[1]-a[1]);
  if(!choices.length)return {issue:"夾持區、通孔避空或墊塊尺寸不合，請更換治具或核對可用尺寸。"};
  const [length,width,height]=choices[0];
  return {support:{assumed,jawHeight,jawWidth,opening,length,width,height,grip:+(jawHeight-height).toFixed(4),stock,clear:true}};
}
function factoryStockSource(state){
  const {blank,source,cad}=state;
  if(!blank.kind)throw Error("請先選擇素材。");
  if(blank.kind==="box"&&!blank.support)throw Error(state.holdingIssue);
  if(["casting","other"].includes(blank.kind)&&!blank.data)throw Error("請載入已對位的素材模型。");
  const ready=factoryPrepareBlank(source,cad,blank);
  state.stockWarnings=ready.warnings;
  return ready.source;
}
