'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),vm=require('node:vm'),path=require('node:path');
const app=vm.createContext({structuredClone});
for(const file of ['cad-measure','sketch-geometry','sketch-projection','sketch-constraints','sketch-modify','selection-groups'])
  vm.runInContext(fs.readFileSync(path.join(__dirname,'../ui/'+file+'.js'),'utf8'),app);
app.modelToSetup=(s,p)=>s.model_axes.map(a=>a.reduce((v,x,i)=>v+x*(p[i]-s.model_origin_mm[i]),0));
app.setupToModel=(s,p)=>s.model_origin_mm.map((v,i)=>v+s.model_axes.reduce((acc,a,j)=>acc+a[i]*p[j],0));
app.sketchPolyline=d=>app.sketchGeometry(d.shape,d.nodes,d.closed).points;
const setup={model_axes:[[1,0,0],[0,1,0],[0,0,1]],model_origin_mm:[0,0,0]};
const near=(a,b,eps=1e-8)=>assert.ok(Math.hypot(...a.map((v,i)=>v-b[i]))<=eps,a+' != '+b);
const eq=(a,b)=>assert.deepEqual(JSON.parse(JSON.stringify(a)),b);
const sketch=(nodes,closed=false)=>({kind:'path',shape:'polyline',nodes,closed});
test('driven dimensions propagate and reject conflicts and cycles without corrupting the sketch',()=>{
  const d=sketch([[0,0],[3,2],[3,4],[1,4]]);
  d.rules=[{type:'fixed',i:0,point:[0,0]},{type:'angle',i:1,j:0,value:30},{type:'distance',i:1,j:0,value:6},
    {type:'perpendicular',i:2,j:1,k:0,l:1},{type:'equal',i:2,j:1,k:0,l:1},{type:'midpoint',i:3,j:1,k:2}];
  assert.equal(app.sketchSolve(d),0);
  near(d.nodes[1],[Math.sqrt(27),3]);
  near(d.nodes[2],[Math.sqrt(27)-3,Math.sqrt(27)+3]);
  near(d.nodes[3],[Math.sqrt(27)-1.5,Math.sqrt(27)/2+3]);
  d.rules[2].value=10;app.sketchSolve(d);
  near(d.nodes[1],[Math.sqrt(75),5]);
  const first=structuredClone(d.nodes);
  d.rules.push({type:'vertical',i:1,j:0});
  assert.throws(()=>app.sketchSolve(d),/過度/);eq(d.nodes,first);
  d.rules.splice(0,1,{type:'horizontal',i:0,j:1});d.rules.pop();
  assert.throws(()=>app.sketchSolve(d),/循環/);
});
test('mixed dimensions and geometric constraints survive node deletion or release',()=>{
  const d=sketch([[1,1],[5,2],[1,5],[4,5],[4,6]]);
  d.rules=[{type:'dx',i:1,j:0,value:2},{type:'distance',i:1,j:0,value:Math.sqrt(5)},
    {type:'vertical',i:2,j:0},{type:'horizontal',i:3,j:2},{type:'symmetric',i:4,j:1,k:0,l:2}];
  app.sketchSolve(d);near(d.nodes[1],[3,2]);near(d.nodes[4],[-1,2]);
  app.sketchRemoveNode(d,3);app.sketchSolve(d);near(d.nodes[3],[-1,2]);
  app.sketchRemoveNode(d,1);assert.equal(d.rules.length,1);assert.equal(d.rules[0].i,1);
});
test('rectangle offsets expand in either winding, shrinking past the center is refused',()=>{
  const a=[[0,0],[5,0],[5,4],[0,4]];
  for(const nodes of [a,[...a].reverse()]){
    const d=sketch(nodes,true);
    const [expanded]=app.sketchModify(d,0,'offset',1);
    eq(expanded.nodes.map(p=>p.join()).sort(),['-1,-1','-1,5','6,-1','6,5']);
    assert.throws(()=>app.sketchModify(d,0,'offset',-3),/反轉/);
  }
  const circle={...sketch([[4,4],[6,4]]),shape:'circle'};
  eq(app.sketchModify(circle,1,'offset',-.5)[0].nodes[1],[5.5,4]);
});
test('rounding and chamfer use true tangent setbacks, trim/extend and split honor path order',()=>{
  const d=sketch([[0,0],[10,0],[10,6]]);
  const [round]=app.sketchModify(d,1,'fillet',2);
  near(round.nodes[1],[8,0]);near(round.nodes.at(-2),[10,2]);
  for(const [x,y] of round.nodes.slice(1,-1))assert.ok(Math.abs(Math.hypot(x-8,y-2)-2)<1e-8);
  eq(app.sketchModify(d,1,'chamfer',1)[0].nodes,[[0,0],[9,0],[10,1],[10,6]]);
  eq(app.sketchModify(d,2,'trim',2)[0].nodes.at(-1),[10,4]);
  eq(app.sketchModify(d,0,'extend',3)[0].nodes[0],[-3,0]);
  const parts=app.sketchModify(d,1,'split');
  eq(app.sketchJoin(parts.map(p=>p.nodes)),[d.nodes]);
  eq(app.sketchModify(d,0,'linear',10,2,3)[2].nodes[1],[30,4]);
  near(app.sketchModify(d,0,'polar',90,0,2)[1].nodes[1],[0,10]);
  eq(d.nodes,[[0,0],[10,0],[10,6]]);
});
test('CAD rebind updates linked circles and conflicts keep the operation blocked',()=>{
  const d=sketch([[1,1],[2,2]]);
  d.anchors=[{i:0,edge:'A',kind:'center',point:[1,1,0]}];
  d.rules=[{type:'horizontal',i:1,j:0}];
  const op={drawing:[d],job:{method:'centerline',parameters:{path:d.nodes}}};
  const cad={edges:[{id:'B',circle:{center_mm:[0,3,0]}}]};
  const pass=app.sketchRebind(op,cad,setup,()=>['B']);
  assert.equal(pass.count,1);eq(pass.op.job.parameters.path,[[0,3],[2,3]]);
  const reject=app.sketchRebind(op,cad,setup,()=>null);
  assert.equal(reject.pending,1);assert.equal(reject.op.geometry_rebind_required,true);
  assert.equal(reject.op.drawing[0].anchors[0].stale,true);eq(op.drawing[0].nodes,[[1,1],[2,2]]);
});
test('smart groups expand by connectivity and tangent, wall normals and radius',()=>{
  const a=[[0,0,0],[1,0,0],[0,1,0]],b=[[1,0,0],[1,1,0],[0,1,0]],c=[[1,0,0],[1,1,0],[1,1,1]];
  const faces=[{id:'A',triangles_mm:[a],edges:['a']},{id:'B',triangles_mm:[b],edges:['a','b']},{id:'C',triangles_mm:[c],edges:['b']}];
  const edges=[{id:'a',points_mm:[a[1],a[2]]},{id:'b',points_mm:[b[0],b[1]]}];
  const cad={faces,edges};
  const pick=k=>app.sketchSelectGroup(cad,faces,true,['A'],k,5,[0,0,1]);
  eq(pick('connected'),['A','B','C']);eq(pick('tangent'),['A','B']);eq(pick('wall'),['C']);
  const circles=[1,2,1].map((r,i)=>({id:String(i),circle:{radius_mm:r}}));
  eq(app.sketchSelectGroup(cad,circles,false,['0'],'radius',1,[0,0,1]),['0','2']);
});
test('project from a rotated vector or along face normal and derive five-axis trim guides',()=>{
  const tri=[[0,0,0],[10,0,-5],[0,10,0]],cad={faces:[{id:'A',triangles_mm:[tri]}]};
  const path=[[1,1],[2,2]],ids=['A'];
  const lines=app.sketchVectorProject(cad,ids,setup,path,[.2,0,-1]);
  near(lines[0][1],[2*Math.sqrt(1.04)/.9,2,-Math.sqrt(1.04)/.9]);
  assert.equal(app.sketchAccessibleXY(cad,ids,setup,lines).length,1);
  const [normal]=app.sketchContactProject(cad,ids,setup,path,0,true);
  near(normal[0],[.8,1,-.4]);
  const guides=app.sketchTrimGuides(cad,ids,setup,path,2);
  near(guides.ruled_low[1],[2,2,-1]);
  near(guides.ruled_high[1],[2+2/Math.sqrt(5),2,-1+4/Math.sqrt(5)]);
  assert.throws(()=>app.sketchVectorProject(cad,ids,setup,path,[0,0,0]),/非零/);
});

test('surface offset uses 3D arc length and a gap stops the operation',()=>{
  const cad={faces:[{id:'A',triangles_mm:[[[0,0,0],[10,0,-5],[0,10,0]]]}]};
  const path=[[2,1],[2,3]];
  const [line]=app.sketchSurfaceOffset(cad,['A'],setup,path,1);
  near(line[0],[2-2/Math.sqrt(5),1,-1+1/Math.sqrt(5)]);
  assert.throws(()=>app.sketchSurfaceOffset(cad,['A'],setup,path,3),/間斷/);
});
test('cone wrap respects local arc length, taper, depth and interpolation',()=>{
  const cone=app.sketchConePath([[0,0],[5,30]],10,45,.5);
  assert.ok(cone.rot_path.length>2);
  assert.equal(cone.radius,15);
  near(cone.rot_path.at(-1),[5,2*180/Math.PI,14.5]);
  for(let i=1;i<cone.rot_path.length;i++){
    const [x,a]=cone.rot_path[i], [x0,a0]=cone.rot_path[i-1],mid=(x+x0)/2;
    assert.ok(Math.abs((a+a0)*Math.PI/360*(10+mid)-6*mid)<=.02);
  }
  assert.throws(()=>app.sketchConePath([[0,0],[6,0]],5,-45,1),/半徑/);
});
