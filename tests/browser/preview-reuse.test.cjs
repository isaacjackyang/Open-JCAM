'use strict';
const h = require('./harness.cjs');
const http = require('node:http');
const {setTimeout: delay} = require('node:timers/promises');

// Exercise the browser's decoder and the real request lifecycle with small
// writes that split UTF-8 characters, progress and an unterminated result.
async function splitResponses(page, cleanup) {
  const html = h.fs.readFileSync(h.path.join(h.ROOT, 'dist/Open-JCAM-Setup.html'));
  const bytes = Buffer.from('{"progress":{"stage":"切削"}}\n\n{"value":{"name":"車銑","id":3}}');
  const server = http.createServer((req, res) => {
    if (req.url !== '/native') {
      res.writeHead(200, {'Content-Type': 'text/html; charset=utf-8'}).end(html);
      return;
    }
    let body = '';
    req.on('data', chunk => { body += chunk; });
    req.on('end', async () => {
      const {size} = JSON.parse(body).project;
      if (size === 0) return res.writeHead(503, {'Content-Type': 'application/json'}).end('{"error":"busy"}');
      res.writeHead(200, {'Content-Type': 'application/x-ndjson'});
      if (size === -1) return res.end('{"error":"invalid result"}\n');
      if (size === -2) return res.end('{"progress":{"stage":"start"}}\n');
      if (size === -3) return res.end('{"value":');
      for (let i = 0; i < bytes.length; i += size) {
        res.write(bytes.subarray(i, i + size));
        await delay(2);
      }
      res.end();
    });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  cleanup(() => server.close());
  await page.goto('http://127.0.0.1:' + server.address().port);
  await page.evaluate(async () => {
    const meta = document.createElement('meta');
    meta.name = 'axiscam-step';
    document.head.append(meta);
    for (const size of [1, 2, 7, 1024]) {
      const steps = [];
      const v = await desktopCall('plan', {size}, p => steps.push(p.stage));
      if (steps.join() !== '切削' || v.id !== 3 || v.name !== '車銑') throw Error('split UTF-8 or final record lost');
    }
    for (const [size, message] of [[0, 'busy'], [-1, 'invalid result'], [-2, '原生引擎沒有回應'], [-3, null]]) {
      let error;
      try { await desktopCall('plan', {size}); } catch (e) { error = e; }
      if (message ? error?.message !== message : !(error instanceof SyntaxError)) throw Error('invalid response accepted: ' + size);
    }
  });
}

h.run(async ({cleanup}) => {
  const browser=await h.launch();
  cleanup(()=>browser.close());
  const page=await h.newPage(browser);
  await page.setContent(h.fs.readFileSync(h.path.join(h.ROOT,'dist/Open-JCAM-Setup.html'),'utf8'));
  await page.evaluate(async part=>{
    const first=await inspectCurrentPart(part);
    if(await inspectCurrentPart(part)!==first)throw Error('unchanged formal inspection repeated');
    part.tools[0].holder_diameter_mm+=1;
    const tool=await inspectCurrentPart(part);
    if(tool===first)throw Error('old holder audit reused');
    part.machine.near_mm=0.1;
    part.machine.limits[0][1]=10;
    const machine=await inspectCurrentPart(part);
    if(machine===tool || !machine.simulation.issues.some(h=>h.axis==='X'))throw Error('new travel ignored');
    if(await inspectCurrentPart(part,undefined,true)===machine)throw Error('manual recheck skipped');
  },h.fixture('arc.part.json'));
  await page.evaluate(async part=>{
    const check=(condition,msg)=>{if(!condition)throw Error(msg);};
    const cold=[],warm=[],edited=[];
    const run=(project,grid,log)=>engineCall("replay-nc",{project,fine_preview:true,preview_grid:grid},p=>log.push(p.stage));
    const a=await run(part,[20,48],cold);
    const b=await run(part,[32,64],warm);
    check(cold.includes("audit") && !warm.includes("audit"), "pitch change recomputed the same audit");
    check(JSON.stringify(a.plan)===JSON.stringify(b.plan),"pitch changed the synchronized trace");
    check(JSON.stringify(a.simulation)===JSON.stringify(b.simulation),"pitch changed the enclosure");
    check(JSON.stringify(a.chuck_replay.shape)!==JSON.stringify(b.chuck_replay.shape),"stale stock grid");
    part.machine.near_mm=part.machine.near_mm===1?2:1;
    await run(part,[32,64],edited);
    check(edited.includes("audit"),"machine edit did not invalidate cached checks");
    const post=await engineCall("post",part);
    let rejected=false;
    try{await engineCall("replay-nc",{project:part,nc:post.nc+"extra",fine_preview:true});}
    catch{rejected=true;}
    check(rejected,"edited NC bypassed readback");
  }, h.fixture("xyzc-dual-turn-mill.part.json"));
  await splitResponses(page, cleanup);
  const data=h.tempDir();
  cleanup(()=>h.fs.rmSync(data,{recursive:true,force:true}));
  const server=await h.serve(data);
  cleanup(()=>server.close());
  await page.goto(server.url);
  await page.evaluate(async part=>{
    const fetchPreview=async(pitch,reuse)=>{
      const steps=[];
      const result=await desktopCall("stock-history",{
        project:part,playback:true,reuse_preview:reuse,preview_pitch_mm:pitch,
      },p=>steps.push(p.stage));
      return {steps,result};
    };
    const cold=await fetchPreview(.25,true);
    const warm=await fetchPreview(.2,true);
    const fresh=await fetchPreview(.2,false);
    if(!cold.steps.includes("trace") || warm.steps.includes("trace") || !fresh.steps.includes("trace"))
      throw Error("native planning did not follow cache policy");
    if(JSON.stringify(warm.result)!==JSON.stringify(fresh.result))
      throw Error("native cached stock differs from a fresh replay");
  },h.fixture("arc.part.json"));
  h.assert(!page.errors.length,page.errors.join('\n'));
  return "Desktop and offline preview reuse, machine and NC invalidation, chunked UTF-8 and errors passed.";
});
