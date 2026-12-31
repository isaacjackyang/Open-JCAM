'use strict';
// Exercise the real background process with a disposable data folder and a
// loopback MTConnect agent. Never read a workstation's configured endpoints.
const http=require('node:http');
const h=require('./harness.cjs');
const {expect}=h;
h.run(async({cleanup})=>{
  const dir=h.tempDir(),config=h.path.join(dir,'factory-fleet.json');
  const env={OPEN_JCAM_DATA_DIR:dir,OPEN_JCAM_FLEET_CONFIG:config,OPEN_JCAM_MES_TOKEN:''};
  cleanup(()=>h.fs.rmSync(dir,{recursive:true,force:true,maxRetries:6,retryDelay:200}));
  const fixture=h.fs.readFileSync(h.path.join(h.ROOT,'docs/demos/factory/cnc-current.xml'),'utf8');
  const requests=[];
  let recovered=false;
  const agent=http.createServer((req,res)=>{
    const now=new Date().toISOString();
    requests.push([req.method,req.url,req.headers['x-axiscam-key']]);
    res.setHeader('Content-Type','application/xml');
    const xml=fixture.replace(/creationTime="[^"]+"/,'creationTime="'+now+'"');
    if(req.url==='/current'){
      res.end(xml.replace(/<Normal ([^>]+)\/>/,'<Fault $1 nativeCode="AL-51">&lt;b&gt;COOLANT&lt;/b&gt;</Fault>'));
      return;
    }
    const clear=recovered&&req.url.startsWith('/sample?from=113&');
    const body=clear?'<DeviceStream name="VMC-01" uuid="mill-01"><ComponentStream component="Controller" componentId="controller">'+
      '<Condition><Normal dataItemId="system" type="SYSTEM" sequence="113" timestamp="'+now+'"/></Condition>'+
      '</ComponentStream></DeviceStream>':'';
    res.end(xml.replace(/<Streams>[\s\S]*<\/Streams>/,'<Streams>'+body+'</Streams>')
      .replace('lastSequence="112" nextSequence="113"',recovered?'lastSequence="113" nextSequence="114"':'$&'));
  });
  await new Promise(resolve=>agent.listen(0,'127.0.0.1',resolve));
  cleanup(()=>new Promise(resolve=>{agent.close(resolve);agent.closeAllConnections();}));
  const host=await h.serve(dir,env);
  let openHost=true;
  cleanup(()=>openHost?host.close():undefined);
  const browser=await h.launch();cleanup(()=>browser.close());
  const page=await h.newPage(browser,{viewport:{width:1480,height:1050}});
  page.setDefaultTimeout(20000);
  const writes=[];
  page.on('request',req=>{
    if(req.method()==='POST'&&new URL(req.url()).pathname==='/factory-fleet')writes.push(req.postDataJSON());
  });
  // Mock the desktop API in this page. Never display real OS notifications.
  await page.addInitScript(()=>{
    window.testAlerts=[];
    window.Notification=class {
      static async requestPermission(){return 'granted';}
      constructor(title,body){window.testAlerts.push({title,...body});}
    };
  });
  await page.goto(host.url);
  const d=page.locator('.ff-dialog');
  const action=id=>d.locator('[data-fleet="'+id+'"]');
  const metric=id=>d.locator('[data-metric="'+id+'"]');
  const open=()=>page.locator('[data-factory=fleet]').click();
  const close=async()=>{await action('close').click();await expect(d).toHaveCount(0);};
  expect(await page.evaluate(async()=>(await fetch('/factory-fleet')).status)).toBe(404);
  await open();
  await expect(d.locator('.ff-blank')).toContainText('factory-fleet.json');
  await expect(action('start')).toBeDisabled();
  // Creating the setup file is local. Even a failed validation must not
  // probe an agent, submit credentials to the host, or download a file.
  const downloads=[],probes=[];
  const track=file=>downloads.push(file.suggestedFilename());
  const deny=route=>{probes.push(route.request().method());return route.abort();};
  const endpoint=/^https?:\/\/[^/]+\.invalid\//;
  await page.route(endpoint,deny);
  page.on('download',track);
  const a='https://agent.invalid/A/current',b='https://b.invalid/current',mes='https://mes.invalid/dispatch';
  for(const invalid of ['https://agent.invalid/A','https://user:test@agent.invalid/current',a+'\n'+a]){
    await action('urls').fill(invalid);
    await action('download').click();
    await expect(action('config-status')).toBeVisible();
    await expect(action('config-status')).toHaveText(/\S/);
  }
  expect(downloads).toEqual([]);
  await action('urls').fill('MC-01 '+a+'\n'+b);
  await action('mes').fill(mes);
  const file=await h.download(page,()=>action('download').click());
  expect(JSON.parse(file)).toMatchObject({machines:[{id:'MC-01',current:a},{id:'MC-02',current:b}],mes,notify:false});
  expect(downloads).toEqual(['factory-fleet.json']);
  expect(probes).toEqual([]);expect(writes).toEqual([]);
  await expect(action('start')).toBeDisabled();
  page.off('download',track);
  await page.unroute(endpoint,deny);
  await action('demo').click();
  await expect(d.locator('[data-machine]')).toHaveCount(6);
  await expect(action('start')).toBeHidden();
  await expect(metric('running')).toHaveText('3 / 6');
  await expect(metric('qty')).toHaveText('538');
  await expect(metric('short')).toHaveText('12');
  await expect(metric('changes')).toHaveText('141');
  await expect(metric('alerts')).toHaveText('2');
  if(process.env.OPEN_JCAM_GUARD_CAPTURE)
    await d.screenshot({path:h.path.join(process.env.OPEN_JCAM_GUARD_CAPTURE,'fleet.png')});
  await d.locator('[data-alert="4"] [data-fleet=show-alert]').click();
  await expect(d.locator('[data-event=alarm]')).toContainText('AL-204');
  await d.locator('[data-alert="4"] [data-fleet=ack]').click();
  await expect(metric('alerts')).toHaveText('1');
  await d.locator('input[type=search]').fill('WO-2403');
  await expect(d.locator('[data-machine]')).toHaveCount(1);
  await expect(d.locator('[data-machine]')).toContainText('O1033');
  await action('live').click();
  await expect(d.locator('.ff-blank')).toContainText('factory-fleet.json');
  expect(writes).toEqual([]);expect(requests).toEqual([]);
  // The configuration can be installed while the workbench is open.
  const current='http://127.0.0.1:'+agent.address().port+'/current';
  h.fs.writeFileSync(config,JSON.stringify({machines:[{id:'CELL1',current}],interval_ms:500,notify:false}));
  await action('refresh').click();
  await expect(action('start')).toBeEnabled();
  await action('notify').click();
  await expect(action('notify')).toHaveText('關閉桌面通知');
  cleanup(()=>h.engine(['fleet','stop'],undefined,env));
  await action('start').click();
  await expect(d.locator('[data-machine=CELL1]')).toContainText('WO-2401',{timeout:18000});
  await expect(d.locator('.ff-alert')).toContainText('<b>COOLANT</b>');
  await expect(d.locator('.ff-alert b')).toHaveCount(0);
  await action('refresh').click();
  await expect.poll(()=>page.evaluate(()=>window.testAlerts.map(a=>a.body)))
    .toEqual(['AL-51 <b>COOLANT</b>']);
  const id=Number(await d.locator('[data-alert]').getAttribute('data-alert'));
  await action('ack').click();
  await expect(metric('alerts')).toHaveText('0');
  await expect(d.locator('.ff-alert')).toHaveAttribute('data-level','seen');
  await close();
  // Close both the workbench page and its native host before changing the
  // controller. The collector must persist the clear while neither exists.
  await page.goto('about:blank');
  await host.close();openHost=false;
  recovered=true;
  await expect.poll(()=>requests.some(([,url])=>url.startsWith('/sample?from=114&')),{timeout:15000}).toBe(true);
  const reopened=await h.serve(dir,env);cleanup(reopened.close);
  await page.goto(reopened.url);
  await open();
  await expect(d.locator('.ff-alert')).toHaveAttribute('data-level','ok');
  await action('stop').click();await action('cancel').click();
  expect(writes).toEqual([{action:'start'},{action:'ack',id}]);
  await action('stop').click();await action('stop-confirm').click();
  await expect(action('start')).toBeEnabled();
  expect(writes.at(-1)).toEqual({action:'stop'});
  expect(requests.every(([method,url,key])=>method==='GET'&&!key&&
    (url==='/current'||/^\/sample\?from=11[34]&count=500$/.test(url)))).toBe(true);
  await close();
  expect(page.errors).toEqual([]);
});
