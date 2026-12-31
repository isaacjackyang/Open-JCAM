'use strict';
const assert=require('node:assert/strict');
const fs=require('node:fs'),path=require('node:path'),vm=require('node:vm');
const test=require('node:test');
const read=name=>fs.readFileSync(path.join(__dirname,'..','ui',name),'utf8');
const en=JSON.parse(read('locales/en.json'));
function example(){
  const setups=['A','B'].map((id,i)=>({
    id,model_origin_mm:[0,i*64,0],
    groups:[{no:'H'+(i+1),rule:{kind:'drill'},holes:[{id:id+'-1',x:20,y:15+i*5,dia:8,bottom:-5}]}]
  }));
  const programs=setups.map(({id},i)=>({
    id,name:'OP'+(i+1)+'0',verified:true,nc_sha256:(i?'b':'a').repeat(64),wcs:54+i,origin_mm:[0,0,0],
    nc:'G90 DO-NOT-PRINT',ops:[{tool:'D8',slot:6,diameter:8,method:'drill',group:'H'+(i+1)}],
    guard:{status:'clear',warning_mm:1,segments:10,side:id,shank_assumed:false,bodies:[{id:'base'}],
      closest:{side:id,clearance_mm:2,component:'holder',body:'stock'}},
    machine_near:false,scope:{not_checked:[]}
  }));
  const result={programs,project:{machine:{model:'xyz'},tools:[{id:'D8',stickout_mm:31.5}]}};
  const meta={revision:'R 1|a',drawing:'D-3',material:'6061',datum:'left',contact:'A'};
  const measurements=setups.map(({id,groups},i)=>({
    id:'target-'+id,side:id,group:groups[0].no,hole:id+'-1',x:20,y:15+i*5,nominal:8,min:7.98,max:8.02,actual:8.014
  }));
  return [{bounds_mm:[[0,0,-10],[100,64,0]],source:'Part'}, {setups,result},meta,measurements,'d'.repeat(64),{}];
}
function render(args,language='zh-TW'){
  const ctx=vm.createContext({inspectionGaps:{spindle_head:'主軸頭'},uiLanguage:language,
    uiText:(key,params={})=>(language==='en'?en[key]??key:key).replace(/\{(\w+)\}/g,(_,k)=>params[k]??'')});
  for(const file of ['factory-guard.js','factory-sheet.js'])vm.runInContext(read(file),ctx);
  return ctx.factorySheet(...args);
}
test('Each side receives its own ID, setup-local inspection target, dimensions and blank fields',()=>{
  const args=example();
  args[3].push({id:'legacy'});
  const html=render(args);
  const [,a,b,review]=html.split('<section>');
  assert.match(a,/>JC1\|dddddddddddd\|A\|R%201%7Ca\|aaaaaaaaaaaa</);
  assert.match(b,/>JC1\|dddddddddddd\|B\|R%201%7Ca\|bbbbbbbbbbbb</);
  assert.match(a,/target-A.*20, 15.*7\.98.*8\.02.*________/);
  assert.match(b,/target-B.*20, 20.*7\.98.*8\.02.*________/);
  assert.match(a,/legacy/);
  assert.doesNotMatch(a,/target-B|8\.014|繞 X 軸/);
  assert.doesNotMatch(b,/target-A|8\.014|legacy/);
  assert.match(b,/繞 X 軸/);
  assert.match(review,/演練輸入值.*8\.014/);
  for(const s of [a,b]){
    assert.equal((s.match(/<h2>/g)||[]).length,6);
    assert.match(s,/stroke="#a64809"/);
    assert.match(s,/D8.*T6.*Ø8.*31\.5/);
    assert.doesNotMatch(s,/暫停演練/);
  }
  assert.doesNotMatch(html,/DO-NOT-PRINT/);
  assert.match(render(args,'en'),/lang="en".*OP20.*20, 20/);
});
test('Clearance, missing report, scope gaps, and upstream review are explicit holds',()=>{
  const args=example(),[a,b]=args[1].result.programs;
  a.guard.status='near';a.scope.not_checked=['spindle_head'];
  b.machine_near=true;
  let [,front,rear]=render(args).split('<section>');
  assert.match(front,/暫停演練.*近接待覆核.*主軸頭/);
  assert.match(rear,/暫停演練.*機件近接待覆核/);
  delete b.guard;
  assert.match(render(args),/缺少防撞報告/);
  const withReport=example();
  withReport.push({rows:[{id:'A',safety:['program'],checks:{}},{id:'B',safety:[],checks:{}}]});
  [,front,rear]=render(withReport).split('<section>');
  assert.match(front,/暫停演練.*程式未通過回讀/);
  assert.match(rear,/暫停演練.*OP10/);
});
test('Labels and revision are escaped, measurements must match the marked hole and setup IDs must match',()=>{
  const args=example();
  args[3][0].hole='other';
  args[3][0].id='<img src=x>';
  args[2].revision='</code><script>alert(1)</script>';
  args[1].result.programs[0].ops[0].tool='<svg onload=attack()>';
  const [,front]=render(args).split('<section>');
  assert.doesNotMatch(front,/<img|<script|<svg onload|stroke="#a64809"/);
  assert.match(front,/&lt;img src=x&gt;/);
  assert.match(front,/%3C%2Fcode%3E/);
  args[1].result.programs[0].id='B';
  assert.throws(()=>render(args),/程式與裝夾不符/);
});
