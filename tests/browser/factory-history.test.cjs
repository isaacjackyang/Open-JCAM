'use strict';
// Exercise both storage paths independently of the shop-floor business rules.
const h=require('./harness.cjs');
const {expect}=h;
h.run(async({cleanup})=>{
  const dir=h.tempDir();
  cleanup(()=>h.fs.rmSync(dir,{recursive:true,force:true}));
  let server=await h.serve(dir);
  cleanup(()=>server?.close());
  const offline=await h.staticServer();
  cleanup(offline.close);
  const browser=await h.launch();cleanup(()=>browser.close());
  const page=await h.newPage(browser);
  const read=()=>page.evaluate(()=>factoryHistoryIO());
  const save=data=>page.evaluate(data=>factoryHistoryIO(data),data);
  const post=body=>page.evaluate(async body=>{
    const key=document.querySelector('meta[name="axiscam-step"]').content;
    return (await fetch('/factory-history',{method:'POST',headers:{'X-AxisCAM-Key':key,'Content-Type':'application/json'},
      body:JSON.stringify(body)})).status;
  },body);
  const empty={revision:0,batches:[],drafts:[],decisions:[]};
  const common={at:'2024-02-29T10:12:30.401Z',job:'d1'.repeat(32),demo:false,signature:{setups:2}};
  const batch={...common,id:'L1',material:'6061',drawing:'A',revision:'B',machine:'XYZ',baseline:{qty:4},
    actual:{qty:4,good:3},eligibility:true,raw:{events:[{seconds:12}]}};
  const draft={...common,id:'D1',timer:{seconds:12}};
  const decision={...common,id:'F1',enabled:true,samples:['L1'],factors:{time:1.1},review:{ok:true}};
  const update={revision:0,batches:[batch],drafts:[draft],decisions:[decision]};
  const saved={...update,revision:1};
  await page.goto(server.url);
  expect(await read()).toEqual(empty);
  expect(await page.evaluate(async()=>(await fetch('/factory-history')).status)).toBe(404);
  expect(await page.evaluate(async()=>(await fetch('/factory-history',{method:'POST',body:'{}'})).status)).toBe(403);
  expect(await save(update)).toEqual(saved);
  expect(await post(empty)).toBe(409);
  const invalid=[
    {extra:'unexpected'}, {batches:[batch,batch]}, {drafts:[{...draft,demo:true}]},
    {decisions:[{...decision,samples:[false]}]}, {batches:[{...batch,job:'abc'}]},
    {batches:[{...batch,at:'2025-02-29T10:12:30Z'}]}, {batches:[{...batch,id:'A '}]},
    {drafts:[{...draft,signature:[]}]},
    {drafts:Array.from({length:65},(_,i)=>({...draft,id:String(i)}))},
    ...['NC','nc_program','linear_nc','G_code','cad','cad_bounds','checks','release','release_token','programs']
      .map(k=>({batches:[{...batch,raw:{events:[{[k]:'x'}]}}]}))
  ];
  for(const patch of invalid)expect(await post({...saved,...patch})).toBe(422);
  expect(await read()).toEqual(saved);
  expect((await page.evaluate(()=>factoryLibraryIO())).revision).toBe(0);
  expect((await page.evaluate(()=>libraryIO())).revision).toBe(0);
  await server.close();server=await h.serve(dir);
  await page.goto(server.url);
  expect(await read()).toEqual(saved);
  expect(await post(update)).toBe(409);
  expect(await save({...saved,drafts:[]})).toEqual({...saved,revision:2,drafts:[]});

  await page.goto(offline.url+'/Open-JCAM-Setup.html');
  expect(await read()).toEqual(empty);
  expect(await save(update)).toEqual(saved);
  await page.reload();
  expect(await read()).toEqual(saved);
  const failed=body=>page.evaluate(body=>factoryHistoryIO(body).then(()=>false,()=>true),body);
  expect(await failed(empty)).toBe(true);
  for(const patch of invalid)expect(await failed({...saved,...patch})).toBe(true);
  expect(await page.evaluate(async data=>{
    data.batches[0].drawing='壹'.repeat(1500000);
    return factoryHistoryIO(data).then(()=>false,()=>true);
  },saved)).toBe(true);
  expect(await page.evaluate(async data=>{
    const write=Storage.prototype.setItem;
    Storage.prototype.setItem=()=>{throw Error('quota');};
    try{return await factoryHistoryIO(data).then(()=>false,()=>true);}
    finally{Storage.prototype.setItem=write;}
  },saved)).toBe(true);
  expect(await read()).toEqual(saved);
  expect(await page.evaluate(async()=>{
    localStorage.setItem(factoryHistoryKey,'{');
    try{await factoryHistoryIO({revision:0,batches:[],drafts:[],decisions:[]});return false;}
    catch{return localStorage.getItem(factoryHistoryKey)==='{';}
  })).toBe(true);
  expect(page.errors).toEqual([]);
});
