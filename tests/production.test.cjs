'use strict';
const fs=require('node:fs'),path=require('node:path'),vm=require('node:vm');
const test=require('node:test'),assert=require('node:assert/strict');
const m=vm.createContext({uiText:x=>x,structuredClone,projectPost:p=>p.operations[0].job.post,
  checkToolLibrary(){},throughDepth:h=>-h.bottom+(h.through?h.dia/2+.5:0)});
for(const name of ['production-core','finish-tools','inspection-plan'])
  vm.runInContext(fs.readFileSync(path.join(__dirname,'..','ui',name+'.js'),'utf8'),m);
const sample=require('../examples/sloped-plate.part.json');
const box={min_mm:[0,0,-10],max_mm:[32,24,0]};
const copy=q=>JSON.parse(JSON.stringify(q));

test('work offset arrays do not mutate the master or cross-link stock histories',()=>{
  const points=m.shopLayout({mode:'grid',nx:2,ny:2,dx:85,dy:55});
  const before=JSON.stringify(sample);
  const b=m.shopBatch(sample,points,'tool',2,box),p=b.project;
  assert.equal(p.operations.length,16);
  assert.equal(new Set(p.setups.map(s=>s.wcs)).size,4);
  assert.equal(p.operations[5].stock_from,p.operations[1].id);
  assert.equal(p.operations[5].setup,'P2');
  p.operations[0].job.parameters.safe=100;
  assert.equal(JSON.stringify(sample),before);
  const q=m.shopLayout({mode:'ring',count:4,radius:60,angle:0});
  assert.deepEqual(copy(q),[[0,0,0],[-60,60,0],[-120,0,0],[-60,-60,0]]);
  assert.throws(()=>m.shopBatch(sample,[[0,0,0],[42,0,0]],'part',0,box),/治具/);
  assert.throws(()=>m.shopBatch(sample,[[0,0,0],[1,0,0]],'part',0,box),/相交/);
  assert.throws(()=>m.shopLayout({mode:'grid',nx:3,ny:3,dx:55,dy:55}),/六/);
  const point=q=>({op:'P1-rough',tool:'T1',q});
  assert.throws(()=>m.shopCheckNeighbors(b,[point([0,0,-1]),point([116,2,-1])]),/包絡/);
  m.shopCheckNeighbors(b,[point([0,0,50]),point([116,2,50])]);
});
test('templates transfer only approved process fields to matching operations',()=>{
  const t=m.shopTemplate(sample,sample.operations);
  t.steps[0].values.safe=6;
  t.steps[0].values.path=[[1234,1234]];
  const p=m.shopApplyTemplate(sample,t,0);
  assert.equal(p.operations[0].job.parameters.safe,6);
  assert.equal(p.operations[0].job.parameters.path,undefined);
  assert.equal(p.operations[0].tool,sample.operations[0].tool);
  t.steps[0].method='drill';assert.throws(()=>m.shopApplyTemplate(sample,t,0));
});
test('process notes require mapping and pilot/thread checks',()=>{
  const notes=m.shopPmiNotes("#25=TEXT_LITERAL('M8x1.25',#3); #31=DESCRIPTIVE_REPRESENTATION_ITEM('HOLE','10 H7');");
  assert.equal(notes[0].pitch,1.25);assert.equal(notes[1].fit,true);
  const h={dia:8,bottom:-16,top:0,kind:'hole',through:false};
  const rule={kind:'tap',pilot:6.8,pitch:1.25,threadDepth:10,ratio:2,peck:2,spot:true};
  assert.deepEqual(copy(m.shopHoleRecipe(h,rule).map(o=>o.key)),['spot','peck','tap']);
  assert.throws(()=>m.shopHoleRecipe(h,{...rule,threadDepth:16}));
  assert.throws(()=>m.shopHoleRecipe(h,{...rule,pilot:9}));
  assert.throws(()=>m.shopHoleRecipe({...h,top:1},rule));
});
test('probe contact IDs, radius compensation, work shift and outliers',()=>{
  const config={x:2,y:4,z:-2,dia:2,size:10,approach:1,over:.4};
  const points=m.shopProbePoints('hole',config);
  assert.equal(points[0].stylus_center[0],6);
  assert.equal(points[0].limit[0],6.4);
  const plan={points,kind:'hole',plus:.01,minus:.05};
  const raw=points.map(p=>[p.id,p.nominal[0]+.03,...p.nominal.slice(1)].join(',')).reverse().join('\n');
  const r=m.shopInspect(plan,raw);assert.equal(r.pass,false);
  assert.deepEqual(copy(r.metrics.center_shift_mm),[.03,0]);
  assert.equal(r.metrics.X_size_mm,10);
  assert.throws(()=>m.shopInspect(plan,raw+'\nX+,2,4,-2'));
  assert.throws(()=>m.shopInspect(plan,raw.split('\n')[0]));
  assert.throws(()=>m.shopProbePoints('hole',{...config,size:3}));
  assert.throws(()=>m.shopProbePoints('surface',config,null,[[1,2,3,0,0,0]]));
});
test('SPC, parallel machine schedule and incomplete time estimate',()=>{
  const stats=m.shopSpc([10,11,12],9,11);assert.equal(stats.mean,11);
  assert.equal(stats.sigma,1);assert.equal(stats.cpk,0);
  assert.equal(m.shopSpc([1,1,1],0,2).cp,null);
  const q=m.shopCosts({known_total_s:60,estimated_cycle_s:null},{qty:3,material:5,wear:2,rate:60,setup:10});
  assert.equal(q.total,34);assert.equal(q.partial,true);
  const seq=m.shopSchedule([['1','A',4,60,0],['2','B',3,60,1],['3','A',1,60,0]],'2026-01-01T00:00Z');
  assert.equal(seq[0].end,seq[2].start);assert.equal(seq[0].end,seq[1].end);
});
test('feed reductions count only new material and do not increase the original feed',()=>{
  const source={segments:[[1,3,4,-2,20,4,-2],[1,20,4,-2,3,4,-2],[2,10,18,-1,20,18,-1]],nominal_feed_mm_min:500};
  const opts={pitch:.1,maxMrr:1000,angle:60,cornerPct:50,minPct:5};
  const r=m.shopFeedPlan(source,4,box,opts);
  assert.ok(r.volume>100);assert.equal(r.records[1].volume,0);
  assert.ok(r.records[0].feed<250);assert.equal(r.records[1].feed,250);
  assert.ok(r.records.every(q=>q.feed<=500&&q.feed>=25));
  const holes={hole_edges:['a','b','c'],job:{parameters:{holes:[[0,0],[80,0],[10,0]]}}};
  assert.equal(m.shopSortHoles(holes).after,80);
  assert.deepEqual(copy(holes.hole_edges),['a','c','b']);
});

test('datum fit reports planar rotation, translation and non-rigid residuals',()=>{
  const rows=[[0,0,0,2,3,1],[10,0,0,2,13,1]];
  const fit=m.shopAlignment(rows,.01);
  assert.equal(fit.angle_deg,90);assert.ok(fit.within_limit);
  fit.offset_mm.forEach((x,i)=>assert.ok(Math.abs(x-[2,3,1][i])<1e-9));
  assert.equal(m.shopAlignment([...rows,[0,10,0,-8,3,2]],.01).within_limit,false);
  assert.throws(()=>m.shopAlignment([rows[0],rows[0]],.01),/重合/);
});
test('hole rules require an unambiguous material, feature and specification',()=>{
  const r={material:'6061-T6',dia:8,minDepth:0,maxDepth:12,minWidth:.01,maxWidth:.04,minRa:.4,maxRa:1.6};
  const choose=(rules,ra=1.6)=>m.shopChooseRule(rules,r.material,{dia:8,bottom:-12},{width:.02,ra});
  assert.equal(choose([r,{...r,material:'brass'}]),r);
  assert.throws(()=>choose([r,r]),/多條/);
  assert.throws(()=>choose([r],3.2),/沒有/);
});
test('batch edits require an unchanged original and identical local segments at each station',async()=>{
  const raw=copy(sample);delete raw.cad;
  const points=[[0,0,0],[85,0,0]];
  assert.throws(()=>m.shopBatch(raw,points,'part',0,box),/方料/);
  raw.inspection_stock=box;
  raw.operations[0].path_edits={source:'old',actions:[{}]};
  const batch=()=>m.shopBatch(raw,points,'part',0,box);
  const b=batch();
  m.pathEditSource=async(p,i)=>({source:p===raw?'old':p.operations[i].setup,segments:[[1,2,3]]});
  await m.shopBatchEdits(b,raw,[]);
  assert.equal(b.project.operations[4].path_edits.source,'P2');
  assert.equal(raw.operations[0].path_edits.source,'old');
  m.pathEditSource=async p=>({source:'old',segments:p===raw?[[0,0,0]]:[[1,2,3]]});
  await assert.rejects(m.shopBatchEdits(batch(),raw,[]),/來源不同/);
  m.pathEditSource=async()=>({source:'stale',segments:[[1,2,3]]});
  await assert.rejects(m.shopBatchEdits(batch(),raw,[]),/來源不同/);
});
test('corner-only reduction is independent of the stock grid',()=>{
  const source={segments:[[1,1,2,0,5,2,0],[1,5,2,0,5,8,0]],nominal_feed_mm_min:500};
  const plan=m.shopFeedPlan(source,.1,box,{pitch:100,maxMrr:0,minPct:10,angle:60,cornerPct:70});
  assert.equal(plan.records[1].feed,350);assert.equal(plan.volume,0);
});
