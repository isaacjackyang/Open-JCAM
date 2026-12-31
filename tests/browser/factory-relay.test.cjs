'use strict';
// The relay is opt-in. All upstream traffic in this test stays on loopback.
const http=require('node:http');
const h=require('./harness.cjs');
const {expect}=h;
h.run(async({cleanup})=>{
  const dir=h.tempDir();
  cleanup(()=>h.fs.rmSync(dir,{recursive:true,force:true}));
  const seen=[],xml='<MTConnectStreams>機台 A</MTConnectStreams>',mes='{"id":"Batch-6"}';
  let serveCnc=(_,res)=>res.end(xml);
  const cncPath='/machine/current?path=1&count=10',mesPath='/work-order';
  const upstream=http.createServer((req,res)=>{
    seen.push({method:req.method,path:req.url,headers:req.headers});
    if(req.url===cncPath)return serveCnc(req,res);
    if(req.url===mesPath)return res.end(mes);
    res.writeHead(404);res.end();
  });
  await new Promise((resolve,reject)=>upstream.once('error',reject).listen(0,'127.0.0.1',resolve));
  cleanup(()=>new Promise(resolve=>{upstream.close(resolve);upstream.closeAllConnections();}));
  const base='http://127.0.0.1:'+upstream.address().port;
  const configuration={OPEN_JCAM_CNC_URL:base+cncPath,OPEN_JCAM_MES_URL:base+mesPath,
    OPEN_JCAM_MES_TOKEN:'',HTTP_PROXY:'http://127.0.0.1:1',http_proxy:'http://127.0.0.1:1',NO_PROXY:'',no_proxy:''};
  let server=await h.serve(dir,configuration);
  cleanup(()=>server.close());
  const browser=await h.launch();cleanup(()=>browser.close());
  const page=await h.newPage(browser);
  await page.goto(server.url);
  const read=(role='cnc',opts={})=>page.evaluate(async({role,opts})=>{
    const key=document.querySelector('meta[name="axiscam-step"]').content;
    const res=await fetch('/factory-feed/'+role,{
      method:opts.method??'GET',cache:'no-store',headers:{'X-AxisCAM-Key':opts.key??key,Authorization:'Bearer browser-only'},
    });
    return {status:res.status,cache:res.headers.get('Cache-Control'),body:await res.text()};
  },{role,opts});
  expect((await read('cnc',{key:'wrong'})).status).toBe(404);
  expect((await read('mes',{method:'POST'})).status).toBe(403);
  expect((await read('cnc?url='+encodeURIComponent(base+'/other'))).status).toBe(404);
  expect((await read('other')).status).toBe(404);
  expect(seen).toEqual([]);
  const result=await Promise.all([read(),read('mes')]);
  for(const [i,text] of [xml,mes].entries()){
    expect(result[i].status).toBe(200);
    expect(result[i].cache).toBe('no-store');
    expect(JSON.parse(result[i].body)).toEqual({text});
  }
  expect(seen.map(r=>r.path).sort()).toEqual([cncPath,mesPath]);
  for(const req of seen){
    expect(req.method).toBe('GET');
    expect(req.headers['cache-control']).toBe('no-cache');
    for(const name of ['referer','authorization','x-axiscam-key','cookie','origin'])
      expect(req.headers[name]).toBeUndefined();
  }
  for(const reply of [
    (_,res)=>{res.writeHead(302,{Location:base+'/forbidden'});res.end('redirect');},
    (_,res)=>{res.writeHead(500);res.end('private error');},
    (_,res)=>{res.writeHead(206);res.end('partial');},
    (_,res)=>res.end(Buffer.from([0xff])),
    (_,res)=>{res.write('x');res.end(Buffer.alloc(2*1024*1024,0x61));},
    (_,res)=>res.end(base+cncPath)
  ]){
    serveCnc=reply;
    const failure=await read();
    expect(failure.status).toBe(503);
    expect(failure.body).not.toContain(base);
    expect(failure.body).not.toContain('private error');
    expect(JSON.parse(failure.body).text).toBeUndefined();
  }
  expect(seen.some(r=>r.path==='/forbidden')).toBe(false);
  // A busy controller does not consume all host slots or block MES reads.
  let hold;
  const waiting=new Promise(resolve=>{serveCnc=(_,res)=>{hold=res;resolve();};});
  const pending=read();
  await Promise.race([waiting,pending.then(()=>{throw Error('Controller request ended before upstream received it');})]);
  // A second client avoids Chromium coalescing identical in-flight GETs.
  const key=await page.evaluate(()=>document.querySelector('meta[name="axiscam-step"]').content);
  const duplicate=await fetch(new URL('/factory-feed/cnc',server.url),{headers:{'X-AxisCAM-Key':key}});
  expect(duplicate.status).toBe(503);
  expect((await duplicate.json()).error).toContain('busy');
  expect((await read('mes')).status).toBe(200);
  hold.end(xml);
  expect((await pending).status).toBe(200);
  await server.close();
  const count=seen.length;
  const token='never-forward-in-plaintext';
  server=await h.serve(dir,{...configuration,OPEN_JCAM_CNC_URL:'http://user:pass@'+base.slice(7)+cncPath,
    OPEN_JCAM_MES_TOKEN:token});
  await page.goto(server.url);
  for(const role of ['cnc','mes']){
    const failed=await read(role);
    expect(failed.status).toBe(422);
    expect(failed.body).not.toContain(token);
    expect(failed.body).not.toContain('user:pass');
    expect(failed.body).not.toContain(base);
  }
  expect(seen.length).toBe(count);
});
