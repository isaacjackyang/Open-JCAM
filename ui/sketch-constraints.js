// Directed dimensions. Each dependent node is solved after its references,
// with at most two independent scalar constraints. Reject cycles and
// incompatible dimensions instead of overriding the user's earlier choice.
const sketchRuleNames = {
  horizontal:"水平", vertical:"垂直", distance:"距離", angle:"角度", dx:"X 間距", dy:"Y 間距",
  radius:"半徑", diameter:"直徑", fixed:"固定位置", coincident:"重合", midpoint:"中點",
  parallel:"平行", perpendicular:"正交", equal:"等長", symmetric:"對稱", tangent:"圓周切線",
};
function sketchRuleRefs(type) {
  if(type==="fixed")return [];
  if(["parallel","perpendicular","equal","symmetric"].includes(type))return ["j","k","l"];
  if(["midpoint","tangent"].includes(type))return ["j","k"];
  return ["j"];
}
function sketchSolve(drawing) {
  const nodes=drawing.nodes.map(p=>p.slice()), drivers=nodes.map(()=>[]), solving=new Set(), done=new Set();
  const conflict=()=>{throw Error("草圖過度約束或尺寸衝突，請移除重複約束。");};
  let freedoms=0;
  for(const {i} of drawing.anchors??[]){
    if(!drivers[i] || drivers[i].length)conflict();
    drivers[i].push({type:"fixed",point:nodes[i]});
  }
  for(const rule of drawing.rules??[]){
    if(!drivers[rule.i] || !Object.hasOwn(sketchRuleNames,rule.type))conflict();
    drivers[rule.i].push(rule);
  }
  function solve(i) {
    if(!nodes[i]||solving.has(i))throw Error("草圖參照遺失或循環，請更換基準節點。");
    if(done.has(i))return nodes[i];
    solving.add(i);
    const local=drivers[i], target=nodes[i];
    const norm=p=>Math.hypot(...p), sub=(a,b)=>[a[0]-b[0],a[1]-b[1]];
    const unit=p=>{const n=norm(p);if(n<1e-8)conflict();return p.map(v=>v/n);};
    const dot=(p,q)=>p[0]*q[0]+p[1]*q[1];
    const point=(a,u,t)=>[a[0]+t*u[0],a[1]+t*u[1]];
    const rotate=([x,y])=>[-y,x];
    const lines=[], circles=[];
    let locked=null;
    for(const rule of local){
      const {type,value}=rule;
      const [a,b,c]=sketchRuleRefs(type).map(k=>solve(rule[k]));
      const d=c&&sub(c,b);
      if(["fixed","coincident","symmetric","midpoint"].includes(type)){
        if(local.length>1)conflict();
        if(type==="fixed")locked=rule.point;
        if(type==="coincident")locked=a;
        if(type==="midpoint")locked=point(a,sub(b,a),.5);
        if(type==="symmetric"){
          const u=unit(d), foot=point(b,u,dot(sub(a,b),u));
          locked=point(a,sub(foot,a),2);
        }
        if(!locked)conflict();
      } else if(["distance","equal","radius","diameter"].includes(type)){
        const r=type==="equal"?norm(d):type==="diameter"?value/2:value;
        if(!(r>0))conflict();
        circles.push({a,r});
      } else {
        const t=value*Math.PI/180;
        const u=type==="angle"?[Math.cos(t),Math.sin(t)] :
          type==="parallel"?unit(d):type==="perpendicular"?rotate(unit(d)):
          type==="tangent"?rotate(unit(sub(b,a))):
          type==="vertical"||type==="dx"?[0,1]:[1,0];
        lines.push({a:type==="dx"?[a[0]+value,a[1]]:type==="dy"?[a[0],a[1]+value]:a,u,ray:type==="angle"});
      }
    }
    if(local.length>2)conflict();
    freedoms+=locked?0:2-local.length;
    let q=locked??target;
    const choose=(p,u,h2)=>{
      if(h2< -1e-8)conflict();
      return point(p,u,(dot(sub(target,p),u)<0?-1:1)*Math.sqrt(Math.max(0,h2)));
    };
    if(lines.length){
      const [{a,u},other]=lines;
      const along=dot(sub(target,a),u);
      q=point(a,u,lines[0].ray?norm(sub(target,a)):along);
      if(other){
        const n=rotate(other.u), k=dot(n,u);
        if(Math.abs(k)<1e-9)conflict();
        q=point(a,u,dot(n,sub(other.a,a))/k);
      }else if(circles.length){
        const [{a:center,r}]=circles, foot=point(a,u,dot(sub(center,a),u));
        const h2=r*r-norm(sub(center,foot))**2;
        q=choose(foot,u,h2);
        if(lines[0].ray&&dot(sub(q,a),u)<0)q=point(foot,u,Math.sqrt(Math.max(0,h2)));
      }
      for(const ln of lines)if(ln.ray&&dot(sub(q,ln.a),ln.u)<1e-8)conflict();
    }else if(circles.length){
      const [{a,r},other]=circles;
      if(other){
        const d=sub(other.a,a),u=unit(d), t=(r*r-other.r**2+norm(d)**2)/(2*norm(d));
        q=choose(point(a,u,t),rotate(u),r*r-t*t);
      } else {
        const d=sub(target,a);
        q=point(a,norm(d)<1e-8?[1,0]:unit(d),r);
      }
    }
    if(q.length!==2 || q.some(v=>!Number.isFinite(v)||Math.abs(v)>10000))conflict();
    solving.delete(i);done.add(i);
    return nodes[i]=q.slice();
  }
  for(let i=0;i<nodes.length;i++)solve(i);
  drawing.nodes=nodes;
  return freedoms;
}

function sketchSetAnchor(drawing,index,hit,cad) {
  const links=(drawing.anchors??[]).filter(a=>a.i!==index);
  // Only persist CAD topology. Blank stock edges are synthetic.
  if(hit?.link && cad?.sha256 && !drawing.rules?.some(r=>r.i===index))
    links.push({i:index,...hit.link});
  if(links.length)drawing.anchors=links;
  else delete drawing.anchors;
}
function sketchRemoveNode(d,index) {
  for(const key of ["rules","anchors"])if(d[key]){
    d[key]=d[key].filter(rule=>{
      const fields=key==="rules"?["i",...sketchRuleRefs(rule.type)]:["i"];
      if(fields.some(k=>rule[k]===index))return false;
      for(const k of fields)if(rule[k]>index)rule[k]--;
      return true;
    });
    if(!d[key].length)delete d[key];
  }
  d.nodes.splice(index,1);
}

// CAD comparison only accepts unambiguous exact matches. A relocated circle
// can be rebound explicitly in the sketch, never by nearest-edge guessing.
function sketchRebind(op,cad,setup,mapEdges) {
  const updated=structuredClone(op);
  const byId=new Map(cad.edges.map(e=>[e.id,e]));
  let count=0, pending=0;
  for(const d of updated.drawing??[]){
    if(!d.anchors?.length)continue;
    const unresolved=[];
    for(const anchor of d.anchors){
      const id=!anchor.stale&&mapEdges([anchor.edge])?.[0];
      const edge=id&&byId.get(id);
      let p;
      if(edge){
        if(anchor.kind==="center")p=edge.circle?.center_mm;
        else if(anchor.kind==="vertex")p=edge.points_mm.find(q=>Math.hypot(...q.map((v,i)=>v-anchor.point[i]))<1e-5);
        else p=anchor.point;
      }
      if(!p){
        anchor.stale=true;unresolved.push(anchor);
        continue;
      }
      anchor.edge=id;anchor.point=p.slice();
      d.nodes[anchor.i]=modelToSetup(setup,p).slice(0,2);
    }
    try{
      if(unresolved.length)throw Error("stale");
      sketchSolve(d);
      const points=sketchPolyline(d);
      if(d.kind==="region")updated.machining_region.points_mm=points;
      else if(updated.job.method==="wrap_a")updated.job.parameters.wrap=points;
      else updated.job.parameters.path=points;
      count++;
    }catch{
      // Retain original editing coordinates until explicitly repaired.
      d.nodes=structuredClone(op.drawing.find(o=>o.kind===d.kind).nodes);
      if(!unresolved.length)for(const a of d.anchors)a.stale=true;
      updated.geometry_rebind_required=true;pending++;
    }
  }
  return {op:updated,count,pending};
}
