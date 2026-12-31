'use strict';
// Exercise the packaged native host, its SQLite revision lock and fixed
// read-only relay against a loopback-only station with an isolated data dir.
const http=require('node:http');
const h=require('./harness.cjs');
const {expect}=h;

h.run(async({cleanup})=>{
  const dir=h.tempDir();
  cleanup(()=>h.fs.rmSync(dir,{recursive:true,force:true}));
  const tool={id:'T4',slot:4,diameter_mm:6,length_mm:63.2,offset_mm:-0.02};
  const station={machine:'VMC-01',controller:'TEST',firmware:'r2',post:'xyz@test',
    fixture:'V-125@1',fixture_origin_mm:[20,-5,2],tools:[tool]};
  const profile={equipment:'workshop-01',hardware:'1'.repeat(64),...station};
  // A non-executable text marker detects line-ending or encoding changes.
  const program={id:'A',nc:'(測試 A)\r\n',wcs:54,origin_mm:[0,0,25]};
  const seen=[];
  let envelope,observed;
  const upstream=http.createServer((req,res)=>{
    seen.push({method:req.method,path:req.url,headers:req.headers});
    if(req.url!=='/station/current'){res.writeHead(404);res.end();return;}
    envelope={version:1,lot:'JOB-471',qty:8,actual:{...station,programs:[program],captured_at:Date.now()}};
    if(observed)envelope={...envelope,version:2,observation:observed};
    res.writeHead(200,{'Content-Type':'application/json; charset=utf-8'});
    res.end(JSON.stringify(envelope));
  });
  await new Promise((resolve,reject)=>upstream.once('error',reject).listen(0,'127.0.0.1',resolve));
  cleanup(()=>new Promise(resolve=>{upstream.close(resolve);upstream.closeAllConnections();}));
  const server=await h.serve(dir,{
    OPEN_JCAM_STATION_URL:'http://127.0.0.1:'+upstream.address().port+'/station/current',
    OPEN_JCAM_STATION_TOKEN:'',OPEN_JCAM_FLEET_CONFIG:h.path.join(dir,'off.json'),
    OPEN_JCAM_MES_URL:'',OPEN_JCAM_ERP_URL:'',OPEN_JCAM_CNC_URL:'',
  });
  cleanup(server.close);
  const browser=await h.launch();cleanup(()=>browser.close());
  const page=await h.newPage(browser);
  await page.goto(server.url);
  const feed='/factory-feed/station',store='/factory-proof';
  const httpCall=(path,body,key)=>page.evaluate(async({path,body,key})=>{
    const headers={'Content-Type':'application/json','X-AxisCAM-Key':
      key??document.querySelector('meta[name="axiscam-step"]').content};
    const r=await fetch(path,{method:body===undefined?'GET':'POST',
      headers,redirect:'error',cache:'no-store',body:JSON.stringify(body)});
    const text=await r.text();
    return {status:r.status,cache:r.headers.get('Cache-Control'),data:r.ok?JSON.parse(text):text};
  },{path,body,key});
  const get=async()=>{
    const r=await httpCall(store);
    expect(r.status).toBe(200);
    return r.data;
  };
  const save=async data=>{
    const result=await httpCall(store,data);
    expect(result.status).toBe(200);
    expect(result.data).toEqual({...data,revision:data.revision+1});
    return result.data;
  };
  expect((await httpCall(store,undefined,'not-a-session')).status).toBe(404);
  expect((await httpCall(feed,undefined,'not-a-session')).status).toBe(404);
  expect((await httpCall(feed,{})).status).toBe(403);
  expect(seen).toEqual([]);
  const initial=await get();
  expect(initial).toEqual({revision:0,profiles:[],logs:[]});
  const response=await httpCall(feed);
  expect(response.status).toBe(200);
  expect(response.cache).toBe('no-store');
  expect(JSON.parse(response.data.text)).toEqual(envelope);
  expect(seen.length).toBe(1);
  expect(seen[0].method).toBe('GET');
  expect(seen[0].path).toBe('/station/current');
  for(const header of ['x-axiscam-key','authorization','cookie','referer','origin'])
    expect(seen[0].headers[header]).toBeUndefined();
  // The observed lot and its NC must not be written to the reference store.
  expect(await get()).toEqual(initial);
  const capture=await page.evaluate(data=>factoryProveReadSnapshot(data,{order:{qty:8}},{lot:'JOB-471'}),envelope);
  expect(capture).toEqual(envelope.actual);
  const first=await save({...initial,profiles:[profile]});
  expect((await httpCall(store,{...initial,profiles:[{...profile,firmware:'stale'}]})).status).toBe(409);
  expect(await get()).toEqual(first);

  const baseline={binding:'a'.repeat(64),previous:'b'.repeat(64),kind:'baseline',
    at:Date.now(),passed:true,by:'QA-1',ref:'A06-report'};
  const trial={...baseline,previous:'c'.repeat(64),kind:'trial',ref:'trial-report',passed:false};
  const second=await save({...first,logs:[baseline]});
  const latest=await save({...second,logs:[baseline,trial]});
  expect((await httpCall(store,second)).status).toBe(409);
  for(const patch of [
    {logs:[]},{logs:[baseline]},{logs:[trial,baseline]},
    {logs:[baseline,{...trial,passed:true}]},
    {logs:[{...baseline,ref:'rewritten'},trial]},
    {logs:[...latest.logs,{...trial,previous:'invalid'}]},
    {logs:[...latest.logs,{...trial,allowed:true}]},
    {logs:[...latest.logs,{...trial,kind:'release'}]},
    {profiles:[profile,profile]},
    {profiles:[{...profile,hardware:'invalid'}]},
    {profiles:[{...profile,fixture_origin_mm:[1,2]}]},
    {profiles:[{...profile,tools:[tool,{...tool,id:'T5'}]}]},
    {profiles:[{...profile,tools:[{...tool,length_mm:0}]}]},
    {profiles:[{...profile,nc:program.nc}]},
    {actual:capture},{allowed:true}
  ]){
    const invalid=await httpCall(store,{...latest,...patch});
    expect(invalid.status).toBe(422);
  }
  expect(await get()).toEqual(latest);
  expect(seen.length).toBe(1);
  observed=require('../../examples/factory-watch.json').observation;
  const observedRead=await page.evaluate(async()=>{
    const state={order:{qty:8}},ctx={watch:{},lot:''};
    const snap=factoryProveReadSnapshot(await factoryProveFeed(),state,ctx);
    return {actual:snap,lot:ctx.lot,observation:ctx.watch.pending};
  });
  expect(observedRead).toEqual({actual:envelope.actual,lot:'JOB-471',observation:observed});
  expect(await get()).toEqual(latest);
  expect(seen.length).toBe(2);
  // Non-tutorial path, still only a mock station. Check JS -> native ->
  // local incident memory, including a simultaneous wrong offset and break.
  const exercise=await page.evaluate(async({profile,program})=>{
    const plan='a'.repeat(64),nc_sha256=[...new Uint8Array(await crypto.subtle.digest('SHA-256',
      new TextEncoder().encode(program.nc)))].map(n=>n.toString(16).padStart(2,'0')).join('');
    const p={...program,verified:true,name:'OP10',revision:'1'.repeat(64),depends_on:'0'.repeat(64),nc_sha256,
      machine_near:false,scope:{not_checked:[]},ops:[{id:'A1',tool:'T4',slot:4,diameter:6}],
      stock:{before_sha256:'2'.repeat(64),after_sha256:'3'.repeat(64)},
      guard:{status:'clear',side:'A',shank_assumed:false,segments:2,bodies:[{id:'vise'}],warning_mm:1,closest:{clearance_mm:7}}};
    const state={source:{},plans:[{result:{verified:true,programs:[p]}}],choice:0,order:{qty:8},
      blank:{kind:'box',width:100,height:64,thickness:12,allowance:1.5,support:{length:100,width:5,height:37}},
      report:{snapshot_sha256:plan}};
    const ctx={demo:false,profile,base:profile,plan,hardware:profile.hardware,lot:'',watch:{events:[]},
      data:{},store:{logs:[]},expected:factoryProveExpected(state,profile)};
    const cfg=factoryWatchTemplate(state,ctx);
    cfg.policy.revision='TEST';cfg.policy.expires_at=Date.now()+600000;
    Object.assign(cfg.policy.tools[0],{h:4,d:0,max_load_pct:65,max_delta_mm:.05});
    Object.assign(cfg.policy.sides[0],{mark_mm:[11,23,0],tolerance_mm:.02,max_angle_deg:.1,max_gap_mm:.03});
    ctx.watch.config=factoryWatchPolicy(cfg,state,ctx);
    ctx.evidencePlan=await factoryProveHash(['test',plan,cfg]);
    const {hardware,equipment,...actual}=profile;
    const stages=[];
    for(const sequence of [1,2,3]){
      const now=Date.now(),broken=sequence===2;
      const observation={session:'sim',sequence,resets:0,mode:'ready',alarm:false,interrupted:false,
        side:'A',program:'OP10',nc_sha256,op:'A1',tool:'T4',slot:4,h:4,d:0,wcs:54,origin_mm:program.origin_mm,
        transform_active:false,measured_length_mm:63.2,broken,peak_load_pct:40,stock_sha256:p.stock.before_sha256,
        last_completed:'',probe:{captured_at:now,calibrated_until:now+600000,side:'A',fixture:profile.fixture,
          stock_mm:[103,67,15],supports_mm:[[100,5,37],[100,5,37]],mark_mm:[11,23,0],gap_mm:0,angle_deg:0,seated:true}};
      const read=structuredClone({...actual,programs:[program],captured_at:now});
      if(broken)read.tools[0].offset_mm=-1;
      ctx.actual=factoryProveReadSnapshot({version:2,lot:'MOCK',qty:8,actual:read,observation},state,ctx);
      ctx.check=await desktopCall('factory-prove',factoryProveInput(state,ctx));
      await factoryWatchCompare(state,ctx,'prepare');
      stages.push({match:ctx.check.matched,fresh:factoryWatchFresh(ctx),hold:ctx.watch.hold,
        issues:ctx.watch.report?.issues.map(i=>i.code),error:ctx.watch.error});
    }
    return stages;
  },{profile,program});
  expect(exercise[0]).toMatchObject({match:true,fresh:true,hold:false,issues:[],error:''});
  expect(exercise[1]).toMatchObject({match:false,fresh:false,hold:true,error:''});
  expect(exercise[1].issues).toContain('breakage');
  expect(exercise[2]).toMatchObject({match:true,fresh:false,hold:true,issues:[],error:''});
  expect(page.errors).toEqual([]);
});
