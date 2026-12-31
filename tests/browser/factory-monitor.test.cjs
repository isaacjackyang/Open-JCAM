'use strict';
// Exercise both real transports against loopback fixtures. Never connect to
// configured factory hosts or write to the operator's own library.
const h=require('./harness.cjs'),http=require('node:http');
const {expect}=h;
h.run(async({cleanup})=>{
  const dir=h.tempDir();cleanup(()=>h.fs.rmSync(dir,{recursive:true,force:true}));
  const xml=h.fs.readFileSync(h.path.join(h.ROOT,'docs/demos/factory/cnc-current.xml'),'utf8');
  const source=JSON.parse(h.fs.readFileSync(h.path.join(h.ROOT,'docs/demos/factory/mes-orders.json'),'utf8'));
  const order=source.orders[0],seen=[];
  let n=0;
  const upstream=http.createServer((req,res)=>{
    seen.push([req.url,req.method,req.headers['x-axiscam-key']]);
    res.setHeader('Access-Control-Allow-Origin','*');
    if(req.url==='/current'){
      n++;
      res.setHeader('Content-Type','application/xml');
      res.end(xml.replace(/creationTime="[^"]+"/,'creationTime="'+new Date().toISOString()+'"')
        .replace('nextSequence="113"','nextSequence="'+(113+n)+'"')
        .replace('>100</PartCount>','>'+(99+n)+'</PartCount>')
        .replace('>T1<',n>1?'>T2<':'>T1<')
        .replace('>ACTIVE<',n===2?'>STOPPED<':'>ACTIVE<'));
    }else if(req.url==='/orders'){
      res.setHeader('Content-Type','application/json');res.end(JSON.stringify(source));
    }else{res.writeHead(404);res.end();}
  });
  await new Promise(resolve=>upstream.listen(0,'127.0.0.1',resolve));
  cleanup(()=>new Promise(resolve=>{upstream.close(resolve);upstream.closeAllConnections();}));
  const base='http://127.0.0.1:'+upstream.address().port;
  const server=await h.serve(dir,{OPEN_JCAM_CNC_URL:base+'/current',OPEN_JCAM_MES_URL:base+'/orders',OPEN_JCAM_MES_TOKEN:''});
  cleanup(server.close);
  const browser=await h.launch();cleanup(()=>browser.close());
  const page=await h.newPage(browser,{viewport:{width:1480,height:1090}});
  page.setDefaultTimeout(18000);
  await page.goto(server.url);
  const dialog=page.locator('.fm-dialog'),status=dialog.locator('output');
  const action=id=>dialog.locator('[data-monitor="'+id+'"]');
  const input=id=>dialog.locator('[data-feed="'+id+'"]');
  const metric=id=>dialog.locator('[data-metric="'+id+'"]');
  const open=()=>page.locator('[data-factory=monitor]').click();
  const close=async()=>{await action('close').click();await expect(dialog).toHaveCount(0);};
  const records=()=>page.evaluate(()=>factoryMonitorIO());
  await open();await action('demo').click();
  await expect(metric('rate')).toHaveText('78.9%');
  await expect(metric('gap')).toContainText('00:03:00');
  await expect(metric('changes').locator('b')).toHaveText('2');
  await expect(metric('pieces')).toContainText('17 / 18');
  expect(seen.length).toBe(0);
  if(process.env.OPEN_JCAM_GUARD_CAPTURE)
    await dialog.screenshot({path:h.path.join(process.env.OPEN_JCAM_GUARD_CAPTURE,'monitor.png')});
  await close();
  expect(await records()).toEqual({revision:0,plans:[],stations:[]});
  const post=update=>page.evaluate(async body=>{
    const headers={'X-AxisCAM-Key':document.querySelector('meta[name="axiscam-step"]').content,'Content-Type':'application/json'};
    return (await fetch('/factory-monitor',{method:'POST',headers,body:JSON.stringify(body)})).status;
  },update);
  expect(await page.evaluate(async()=>(await fetch('/factory-monitor')).status)).toBe(404);
  expect(await post({revision:0,plans:[],stations:[{id:'s',demo:true}]})).toBe(422);
  // An unregistered machine can be watched. No production log is fabricated.
  await open();
  await input('cnc').fill(base+'/current');await input('mes').fill(base+'/orders');
  await action('start').click();
  await expect(metric('order')).toContainText('WO-2401');
  // One change requires a second poll, scheduled three seconds after the
  // first local save. Allow a full poll and I/O timeout on slower runners.
  await expect(metric('changes').locator('b')).toHaveText('1',{timeout:14000});
  await expect(dialog.locator('.fm-tag select')).toHaveCount(1,{timeout:14000});
  await action('start').click();
  await dialog.locator('.fm-tag select').selectOption('等待材料');
  await expect(dialog.locator('.fm-cause')).toContainText('等待材料');
  const logs=await records();
  expect(await post({...logs,revision:0})).toBe(409);
  for(const field of ['url','gcode','nc','authorization','secret','token','release']){
    const invalid=structuredClone(logs);invalid.stations[0].last[field]='no';
    expect(await post(invalid)).toBe(422);
  }
  expect(logs.stations[0].stats.qty).toBeGreaterThanOrEqual(2);
  expect(logs.stations[0].stats.stop).toBeGreaterThan(0);
  expect(logs.stations[0].stats.active).toBeGreaterThan(0);
  expect(JSON.stringify(logs)).not.toContain('http://');
  await close();
  expect((await page.evaluate(()=>factoryHistoryIO())).batches.length).toBe(0);
  // A synthetic registered job in the isolated native SQLite data folder.
  await page.evaluate(async order=>{
    const quote={qty:3,good:3,rate:1200,minutes:10,setup_min:1,wear:6,material:30,machine:200,
      fixture:10,extra:5,total:251,unit:251/3,tools:[]};
    const data=await factoryMonitorIO(),at=new Date().toISOString(),{job,id,machine,workOrder}=order;
    const routes=order.programs.map(p=>({code:p.program,digest:p.sha256,side:'A',name:'OP10'}));
    data.plans.push({id,at,demo:false,machine,workOrder,routes,
      base:{id,job,at,demo:false,eligibility:false,drawing:'QA',revision:'R1',source:'import',machine,
        material:'6061',signature:{},actual:{},baseline:quote,raw:quote}});
    await factoryMonitorIO(data);
  },order);
  const scheduleIds=()=>page.evaluate(async()=>{
    const source=await factoryScheduleRead();
    return factorySchedulePrepare(source).queue.map(j=>j.id);
  });
  expect(await scheduleIds()).toEqual([order.id]);
  order.finished=true;order.actual={qty:3,good:2,minutes:15,wear:10};
  order.programs[0].sha256='c'.repeat(64);
  await open();await dialog.locator('.fm-config summary').click();await input('relay').check();
  await action('start').click();
  await expect(status).toContainText('識別碼不符');
  expect((await page.evaluate(()=>factoryHistoryIO())).batches).toEqual([]);
  order.programs[0].sha256='b'.repeat(64);
  await expect(metric('pieces')).toContainText('已完成報工',{timeout:15000});
  await expect(metric('qty').locator('b')).not.toHaveText('—');
  await close();
  const ledger=await page.evaluate(()=>factoryHistoryIO());
  expect(ledger.batches.length).toBe(1);
  const batch=ledger.batches[0];
  expect(batch.actual.tracking.workOrder).toBe(order.workOrder);
  expect(batch.actual.minutes).toBe(15);expect(batch.actual.good).toBe(2);
  expect(batch.actual.total).toBe(355);
  expect(await scheduleIds()).toEqual([]);
  const oldN=n;
  await page.reload();await open();
  await expect(metric('code')).toContainText('O1001');
  await expect(metric('pieces')).toContainText('已完成報工');
  expect((await records()).stations.length).toBe(2);
  expect(n).toBe(oldN);
  expect(seen.every(([url,method,key])=>['/current','/orders'].includes(url)&&method==='GET'&&!key)).toBe(true);
  await close();
  // P3-6 entry should bind actual hashes and aliases without live demo writes.
  await page.locator('[data-factory=open]').click();
  const planner=page.locator('.factory-dialog');
  await planner.locator('[data-factory=feedback]').click();
  await planner.locator('[data-batch=monitor]').click({timeout:90000});
  await expect(action('start')).toBeHidden();
  await input('alias0').fill('O0200');
  const output=JSON.parse(await h.download(page,()=>action('register').click()));
  expect(output.orders[0].programs[0].program).toBe('O0200');
  expect(output.orders[0].programs[0].sha256).toMatch(/^[a-f0-9]{64}$/);
  expect(output.orders[0].job).toMatch(/^[a-f0-9]{64}$/);
  await close();await expect(planner.locator('.fac-compare')).toBeVisible();
  expect((await records()).plans.length).toBe(1);
  expect(page.errors).toEqual([]);
});
