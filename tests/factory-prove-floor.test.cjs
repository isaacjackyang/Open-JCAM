'use strict';
const assert=require('node:assert/strict');
const fs=require('node:fs'),path=require('node:path'),test=require('node:test'),vm=require('node:vm');
const c=vm.createContext({});
for(const name of ['factory-floor','factory-guard','factory-drawing-read','factory-drawing-model','factory-drawing','factory-prove-floor']){
  vm.runInContext(fs.readFileSync(path.resolve(__dirname,'../ui',name+'.js'),'utf8'),c,{filename:name+'.js'});
}
const drawings=vm.runInContext('factoryDrawingSessions',c);
function fixture(demo=true){
  const hole=(id,dia,x,through=true)=>({id,dia,x,y:10,kind:'hole',top:0,bottom:through?-12:-5,through});
  const groups=[
    {no:'H1',side:'A',holes:[hole('one',8,10),hole('two',8,20)],rule:{kind:'drill'}},
    {no:'H2',side:'A',holes:[hole('three',5,30)],rule:{kind:'tap',nominal:6,pitch:1}},
    {no:'H3',side:'B',holes:[hole('four',10,25,false)],rule:{kind:'drill'}}
  ];
  const setups=['A','B'].map(id=>({id,groups:groups.filter(g=>g.side===id)}));
  const scan={setups:setups.map(s=>({id:s.id,holes:s.groups.flatMap(g=>g.holes)})),unresolved:[]};
  const programs=setups.map((s,i)=>({id:s.id,verified:true,nc_sha256:(i?'1':'0').repeat(64),name:'OP'+(10+i*10),
    wcs:54+i,ops:[{tool:'T1'},{tool:'T1'}],guard:{status:'clear',shank_assumed:false},scope:{not_checked:[]}}));
  const result={verified:true,project:{tools:[{id:'T1',slot:1}]},programs};
  const state={cad:{bounds_mm:[[3,6,-12],[103,70,0]]},meta:{drawing:'J',revision:'A'},scan,
    demo:demo?'floor':false,measurements:[],choice:0,plans:[{setups,result}],order:{qty:10},
    report:{snapshot_sha256:'f'.repeat(64),floor:{training_only:false,rows:[]},release:{allowed:false}}};
  let count=0;
  const at=Date.now()-100;
  const ctx={job:'4'.repeat(64),lot:'L1',demo,data:{},ready:true,changed(){count++;},
    canEdit:()=>true,plan:state.report.snapshot_sha256,store:{revision:3},
    check:{matched:true,binding:'a'.repeat(64),status:'baseline',expires_at:at+300000},actual:{captured_at:at}};
  const inspect=()=>c.factoryProveInspection(state,ctx);
  const edit=(type,extra)=>c.factoryProofEdit(state,ctx,{type,...extra});
  const submit=()=>edit('scan',{value:inspect().token});
  const reading=(id,value,piece=1)=>({job:ctx.job,id,value,piece});
  return {state,ctx,inspect,edit,submit,reading,count:()=>count,programs};
}
test('Scoped scans follow fixtures, tools, programs, first piece and flip without touching release',()=>{
  const {state,ctx,inspect,edit,submit,count}=fixture(),before=structuredClone(state);
  assert.equal(inspect().status,'unknown');
  assert.deepEqual(Array.from(inspect().steps,s=>s.id),['JOB','A-FIX','A-WCS','A-T1','A-NC','A-QC','B-FLIP','B-FIX','B-WCS','B-T1','B-NC','B-QC']);
  assert.throws(()=>edit('scan',{value:'JC7|'+ctx.job+'|A-FIX'}));
  assert.equal(count(),0);
  const token=inspect().token;
  submit();
  assert.throws(()=>edit('scan',{value:token}));
  edit('pause');assert.throws(submit);edit('pause');
  while(inspect().step.kind!=='measure')submit();
  assert.throws(submit);
  edit('demo');
  while(inspect().step)submit();
  const r=inspect();
  assert.equal(r.status,'pass');assert.equal(r.index,12);
  const report=c.factoryProofReport(state,ctx);
  assert.equal(report.kind,'first_piece_draft');
  assert.equal(report.steps.every(s=>s.scanned_at>0),true);
  assert.equal(report.samples.length,24);
  assert.equal(report.checks.find(p=>p.id==='A-D1').first,8);
  assert.equal(report.checks.find(p=>p.id==='A-D1').delta.toFixed(3),'0.008');
  assert.equal(report.release,undefined);
  assert.deepEqual(state,before);
  assert.equal(count(),15);
});
test('Nominal model sizes never inherit a guessed tolerance. Drawing annotations can seed limits.',()=>{
  const {state,ctx,edit,inspect,reading}=fixture(false);
  assert.throws(()=>edit('demo'));
  assert.throws(()=>edit('import',{samples:[reading('A-D1',8)]}));
  const manual='UNITS mm\n2X Ø8 ±0.01 THRU\nX=100 ±0.2\nY=64\nZ=12 +0.05/-0.1';
  drawings.set(state,{cad:state.cad,unit:'auto',applied:manual,manual});
  const r=inspect(),point=id=>r.rows.find(p=>p.id===id);
  assert.equal(point('A-D1').min,7.99);
  assert.equal(point('A-D2').max,8.01);
  assert.equal(point('A-D1').source,'drawing');
  assert.equal(point('Z').min,11.9);
  assert.equal(point('Y').source,undefined);
  assert.equal(point('X').gauge,'游標卡尺');
  assert.equal(point('A-T3').gauge,'螺紋通止規');
  assert.equal(point('B-Z1').gauge,'深度測微器');
  edit('limit',{id:'Y',min:63.9,max:64.1});
  edit('import',{samples:[reading('Y',64.1)]});
  assert.equal(inspect().rows.find(p=>p.id==='Y').status,'pass');
  assert.throws(()=>edit('limit',{id:'Y',min:62,max:66}));
  assert.throws(()=>edit('limit',{id:'A-D1',min:7,max:9}));
  assert.equal(ctx.data.floor.samples.length,1);
});
test('JSON and CSV are strict, job-bound, atomic and never overwrite or hide a previous failure',()=>{
  const {state,ctx,edit,inspect,reading,submit}=fixture();
  const parse=(txt,kind='csv')=>c.factoryProofRead(txt,kind,ctx.job,inspect().rows,inspect().draft.samples);
  const header='job,id,piece,value\r\n';
  for(const bad of ['other,rows\n1,2',header+ctx.job+',A-D1,1,',header+ctx.job+',A-D1,1,=8',
    header+ctx.job+',A-D1,0,8',header+ctx.job+',none,1,8',header+'foreign,A-D1,1,8'])assert.throws(()=>parse(bad));
  for(const bad of [[],[reading('A-T3',2)],[{...reading('X',99),release:true}],[reading('A-D1','8')],
    [reading('X',100),reading('X',100)]])assert.throws(()=>parse(JSON.stringify(bad),'json'));
  const records=parse('\uFEFF'+header+ctx.job+',A-D1,2,8.04\r\n'+ctx.job+',A-D1,1,8.02');
  edit('import',{samples:records});
  assert.throws(()=>parse(header+ctx.job+',A-D1,2,8'));
  assert.throws(()=>edit('import',{samples:[reading('Y',64),reading('X',100,11)]}));
  assert.equal(inspect().draft.samples.length,2);
  const more=[reading('A-D1',8,3),reading('A-T3',0)];
  edit('import',{samples:parse(JSON.stringify(more),'json')});
  const r=inspect();
  assert.equal(r.status,'fail');
  const p=r.rows.find(p=>p.id==='A-D1');
  assert.deepEqual(Array.from(p.fail),[2]);
  assert.equal(p.first,8.02);assert.equal(p.last,8);
  assert.equal(r.rows.find(p=>p.id==='A-T3').status,'fail');
  assert.throws(submit);
  assert.equal(c.factoryProofReport(state,ctx).status,'fail');
});
test('No promotion from incomplete setups, active safety stops, missing checks or changed draft scope',()=>{
  for(const invalidate of [
    x=>x.ctx.ready=false,x=>x.programs[0].guard.status='near',x=>x.programs[1].verified=false,
    x=>x.state.report.floor.training_only=true,x=>x.state.report.floor.rows.push({safety:['paused']}),
    x=>x.state.meta.revision='',x=>x.state.plans=[]
  ]){
    const x=fixture();invalidate(x);
    assert.equal(x.inspect().status,'unknown');
    assert.equal(x.inspect().token,'');
    assert.throws(x.submit);
    assert.ok(x.inspect().rows.length>0);
  }
  for(const change of [
    x=>x.ctx.job='5'.repeat(64),x=>x.ctx.lot='L2',x=>x.state.meta.revision='B',
    x=>x.programs[1].nc_sha256='9'.repeat(64),x=>x.ctx.data.floor.scans[0].id='B-WCS',
    x=>x.ctx.data.floor.samples[0].value=NaN,x=>x.ctx.data.floor.limits.push({id:'X',min:0,max:200})
  ]){
    const x=fixture();x.submit();x.edit('demo');change(x);
    assert.equal(x.inspect().stale,true);
    assert.equal(x.inspect().status,'unknown');
    assert.equal(x.inspect().draft.samples.length,0);
    assert.throws(x.submit);
    x.edit('reset');assert.equal(x.ctx.data.floor,undefined);
  }
});
test('Unresolved drawing annotations remain open even with all demo readings available',()=>{
  const {state,edit,submit,inspect}=fixture();
  const manual='UNITS mm\nRa 1.6\nY = 83\nM6×1';
  drawings.set(state,{cad:state.cad,manual,applied:manual,unit:'auto'});
  edit('demo');
  while(inspect().step.kind!=='measure')submit();
  assert.throws(submit);
  assert.equal(inspect().pending,true);
  assert.equal(inspect().status,'unknown');
  assert.match(inspect().notes.join(' '),/粗糙度儀/);
});

test('Rechecks live state on every edit even before the expiry timer or view refresh',()=>{
  for(const change of [
    x=>x.ctx.ready=false,x=>x.ctx.canEdit=()=>false,x=>delete x.ctx.canEdit,x=>x.ctx.check=null,
    x=>x.ctx.check.status='revoked',x=>x.ctx.check.matched=false,x=>x.ctx.check.expires_at=Date.now()-1,
    x=>x.ctx.plan='7'.repeat(64),x=>x.ctx.actual=null,x=>x.ctx.actual.captured_at=Date.now()+60000,
    x=>{x.ctx.actual.captured_at=Date.now()-300000;x.ctx.check.expires_at=x.ctx.actual.captured_at+300000;}
  ]){
    const x=fixture();
    x.submit();
    const before=structuredClone(x.ctx.data),token=x.inspect().token;
    change(x);
    assert.throws(()=>x.edit('scan',{value:token}));
    assert.throws(()=>x.edit('import',{samples:[x.reading('X',100)]}));
    assert.throws(()=>x.edit('demo'));
    assert.throws(()=>x.edit('reset'));
    assert.deepEqual(structuredClone(x.ctx.data),before);
    assert.equal(x.count(),1);
  }
  const x=fixture(false);
  x.ctx.canEdit=()=>false;
  assert.throws(()=>x.edit('limit',{id:'X',min:99,max:101}));
  assert.equal(x.ctx.data.floor,undefined);
});

test('Reject delayed imports across polls, detached controls, concurrent edits and same-job snapshot replacement',async()=>{
  for(const mutate of [
    x=>x.ctx.canEdit=()=>false,x=>x.ctx.ready=false,x=>x.ctx.check={...x.ctx.check},
    x=>x.ctx.actual={...x.ctx.actual},x=>x.ctx.check.binding='8'.repeat(64),
    x=>x.ctx.store.revision++,x=>x.ctx.data={},x=>x.submit(),x=>x.ctx.job='0'.repeat(64),
    x=>x.state.meta.revision='B',x=>x.connected=false
  ]){
    const x=fixture();
    x.connected=true;
    let resolve;
    const file={name:'input.json',size:100,text:()=>new Promise(r=>{resolve=r;})};
    const ticket=c.factoryProofTicket(x.ctx,x.inspect());
    const pending=c.factoryProofImport(x.state,x.ctx,file,ticket,()=>x.connected);
    const row=x.reading('X',100);
    mutate(x);
    const count=x.count(),before=structuredClone(x.ctx.data);
    resolve(JSON.stringify([row]));
    await assert.rejects(pending);
    assert.equal(x.count(),count);
    assert.deepEqual(structuredClone(x.ctx.data),before);
  }
});

test('An unchanged poll preserves the panel but obsolete bindings and edits during pause cannot commit',async()=>{
  const x=fixture();
  const display=c.factoryProofTicket(x.ctx,x.inspect());
  const file={name:'input.csv',size:100,text:async()=>'job,id,piece,value\n'+x.ctx.job+',X,1,100'};
  x.ctx.check={...x.ctx.check};x.ctx.actual={...x.ctx.actual};
  await c.factoryProofImport(x.state,x.ctx,file,display,()=>true);
  assert.equal(x.inspect().rows[0].first,100);
  assert.throws(()=>c.factoryProofEdit(x.state,x.ctx,{type:'scan',value:x.inspect().token},display));
  x.edit('pause');
  assert.throws(()=>x.edit('import',{samples:[x.reading('Y',64)]}));
  x.edit('pause');x.submit();
  const old=c.factoryProofTicket(x.ctx,x.inspect());
  x.ctx.data={};x.ctx.check.binding='3'.repeat(64);
  assert.throws(()=>c.factoryProofEdit(x.state,x.ctx,{type:'import',samples:[x.reading('X',100)]},old));
  assert.equal(x.ctx.data.floor,undefined);
});
