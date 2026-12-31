'use strict';
const assert=require('node:assert/strict'),test=require('node:test'),crypto=require('node:crypto'),fs=require('node:fs'),path=require('node:path'),vm=require('node:vm');
const c=vm.createContext({crypto:crypto.webcrypto,TextEncoder,Uint8Array,uiText:s=>s});
vm.runInContext(fs.readFileSync(path.join(__dirname,'../ui/factory-kit.js'),'utf8'),c);
const hash=x=>crypto.createHash('sha256').update(x).digest('hex');
function example(status='review'){
  const cad={sha256:hash('CAD')},state={cad,meta:{drawing:'圖號<script>alert(1)</script>',material:'AL',revision:'A',datum:'fixture'},
    scan:{unresolved:[],warnings:[]},measurements:[{id:'A1',nominal:10,min:9,max:11,actual:'DO NOT STORE'}],order:{qty:100},blank:{kind:'box',width:80}};
  const programs=['A','B'].map((id,i)=>{
    const nc='(測試 '+id+')\r\n</code><script>alert(2)</script>\n';
    return {id,name:'../../'+id,revision:hash(id),depends_on:i?hash('A'):null,verified:true,nc,nc_sha256:hash(nc),
      guard:{status:'clear',shank_assumed:false},scope:{not_checked:[]},stock:{before_sha256:hash('s'+i),after_sha256:hash('s'+(i+1))},
      ops:[{id:'OP'+i,method:'drill',tool:'T1'}]};
  });
  const project={cad,tools:[{id:'T1',slot:1}],setups:programs.map(p=>({id:p.id})),
    operations:programs.map(p=>({...p.ops[0],setup:p.id,job:{method:'drill'}}))};
  const result={project,programs,revision:hash('work'),blockers:[],verified:true,virtual_only:true};
  const plan={programs,project,jobs:[],issues:[],cost:{total:100},route:{key:'AB',setups:project.setups,result}};
  const q={revision:result.revision,drawing:cad.sha256,virtual_only:true,allowed:false,status,checked:2,total:2,issues:[],walls:[],grid:{missing:0,excess:0,unverified:0,outside:false},
    exact:{status:'review',source:'explicit',missing_mm3:0,excess_mm3:0,gouge_mm3:0,contacts:0},
    collision:{status:'review',programs:2,issues:0,segments:15,virtualOnly:true}};
  return {state,plan,q};
}
// Inspect local and central records independently of the browser writer.
function unpack(bytes){
  const b=Buffer.from(bytes),end=b.length-22,n=b.readUInt16LE(end+10);
  assert.equal(b.readUInt32LE(end),0x06054b50);
  let d=b.readUInt32LE(end+16);assert.equal(d+b.readUInt32LE(end+12),end);
  const out=new Map();
  for(let i=0;i<n;i++){
    const p=b.readUInt32LE(d+42);
    assert.equal(b.readUInt32LE(p),0x04034b50);assert.equal(b.readUInt32LE(d),0x02014b50);
    assert.equal(b.readUInt16LE(p+8),0);assert.equal(b.readUInt16LE(d+10),0);
    const len=b.readUInt16LE(p+26),size=b.readUInt32LE(p+18),start=p+30+len;
    const name=b.toString('utf8',p+30,start),data=b.subarray(start,start+size);
    assert.match(name,/^[a-z0-9.]+$/);assert.equal(name,b.toString('utf8',d+46,d+46+len));
    assert.equal(size,b.readUInt32LE(d+24));
    let crc=-1;
    for(const x of data){crc^=x;for(let j=0;j<8;j++)crc=(crc>>>1)^((crc&1)*0xedb88320);}
    assert.equal(b.readUInt32LE(p+14),(~crc)>>>0);assert.equal(b.readUInt32LE(p+14),b.readUInt32LE(d+16));
    assert.ok(!out.has(name));out.set(name,data.toString());d+=46+len;
  }
  assert.equal(d,end);
  const m=JSON.parse(out.get('manifest.json'));
  assert.equal(m.virtual_only,true);assert.equal(m.allowed,false);assert.equal(m.entries.length,n-1);
  for(const f of m.entries){assert.equal(f.sha256,hash(out.get(f.name)));assert.equal(f.bytes,Buffer.byteLength(out.get(f.name)));}
  return out;
}
const kit=async({state,plan,q})=>unpack(await c.factoryKit(state,plan,q));
test('printable UTF-8 package has valid ZIP checksums, controlled names, escaped documents and no inspection observations',async()=>{
  const x=example(),before=JSON.stringify(x),data=await kit(x);
  assert.equal(JSON.stringify(x),before);
  for(const name of ['setups','operations','tools','quality','cost','inspection'])assert.equal(JSON.parse(data.get(name+'.json')).allowed,false);
  assert.equal(JSON.parse(data.get('cost.json')).cost.total,100);
  assert.doesNotMatch(data.get('inspection.json'),/DO NOT STORE/);
  assert.match(data.get('index.html'),/圖號&lt;script/);assert.doesNotMatch(data.get('programs.html'),/<script>/);
  assert.match(data.get('02.nc.txt'),/PREVIEW 1/);
});
test('unknown quality or training can provide only a numbered HTML review when matching readback and no collision',async()=>{
  for(const x of [example('unknown'),example()]){
    if(x.q.status==='review')x.state.demo=true;
    const data=await kit(x);
    assert.match(data.get('programs.html'),/PREVIEW 01/);assert.equal(data.has('01.nc.txt'),false);
  }
});
test('one stale program, risk or unverified chain withholds all NC text, but leaves a diagnostic kit',async()=>{
  for(const mutate of [x=>x.plan.programs[1].nc+=' ',x=>x.plan.programs[0].verified=false,
    x=>x.plan.route.result.virtual_only=false,x=>x.q.allowed=true,x=>x.q.status='blocked',
    x=>x.q.collision.status='blocked',x=>x.q.collision.issues++,x=>x.q.collision=null,
    x=>x.plan.programs[0].guard.status='near',x=>x.plan.programs[1].stock.before_sha256=hash('bad'),
    x=>x.q.drawing=hash('bad'),x=>x.plan.project.operations[0].tool='WRONG',x=>x.plan.issues.push('error'),
    x=>x.plan.route.result.blockers.push('pending'),x=>x.plan.programs[0].scope.not_checked.push('fixture')]){
    const x=example();mutate(x);const data=await kit(x);
    assert.equal(data.has('programs.html'),false,String(mutate));
    assert.ok(data.has('index.html'));assert.equal(data.has('02.nc.txt'),false);
  }
  const draft=unpack(await c.factoryKit({},{}));
  assert.equal(JSON.parse(draft.get('manifest.json')).mode,'diagnostic');
});
test('diagnostic archive includes blank CAD checks and the first risky NC line',async()=>{
  const x=example();x.q.status='blocked';
  x.q.collision.first={side:'A',op:'OP1',tool:'T2',line:77};
  x.plan.route.setups[0].groups=[{no:'H2',holes:[{id:'hole',x:3,y:5,dia:6}]}];
  x.state.scan.setups=[{id:'A',pockets:[{face:'F1',depth:2}]}];
  const data=await kit(x),checks=JSON.parse(data.get('inspection.json')).inspection;
  assert.equal(checks.at(-1).nominal,2);
  assert.equal(checks.at(-2).location,'X 3 Y 5');
  assert.equal(checks.at(-2).min,null);
  assert.equal(JSON.parse(data.get("quality.json")).collision.first.line,77);
  assert.equal(data.has('programs.html'),false);
});
test('refuses unsafe entry names and source changes during asynchronous export',async()=>{
  assert.throws(()=>c.factoryKitZip([{name:'../x',bytes:new Uint8Array()}]));
  const x=example(),pending=c.factoryKit(x.state,x.plan,x.q);
  x.plan.programs[0].nc+=' changed';
  await assert.rejects(pending,/重新核對/);
});
