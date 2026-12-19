// Exercise each catalog entry through the same size selection and draft commit
// as the workbench. Native face geometry is prepared in native-face.test.cjs.
'use strict';
const h=require('./harness.cjs');
const {BINDINGS_CAD}=require('./models.cjs');
const {expect}=h;

h.run(async({cleanup})=>{
  const browser=await h.launch();
  cleanup(()=>browser.close());
  const page=await h.newPage(browser);
  await page.context().setOffline(true);
  await page.setContent(h.fs.readFileSync(h.path.join(h.ROOT,'dist/Open-JCAM-Setup.html'),'utf8'));

  const exercise=async desktop=>{
    const results=[];
    for(const [key,method] of Object.entries(CAM_METHODS.methods)){
      if(method.machine==='xyzc' || key==='native_ball_uv')continue;
      if(desktop ? !['mesh_adaptive','mesh_steep_shallow'].includes(key) : key==='mesh_adaptive')continue;
      try{
        const part=emptyWorkpiece(key,virtualProfile(method.machine),standardLibrary('xyz'),true);
        const item=newToolpathDraft(part,null,null,key,methodDraftSettings(part,key));
        await applyToolpathEdit(part,{kind:'draft',item});
        const plan=await nativeCall('plan',part), output=await nativeCall('post',part);
        if(!(plan.trace.length>0 && output.readback.lines>0))throw Error('Empty path or program');
        results.push({key,machine:method.machine,tool:part.operations[0].tool,
          moves:plan.trace.length,lines:output.readback.lines});
      }catch(e){results.push({key,error:e.message});}
    }
    return results;
  };
  const offline=await page.evaluate(exercise,false);
  expect(offline.filter(r=>r.error)).toEqual([]);
  expect(offline.length).toBeGreaterThanOrEqual(60);
  const report=(host,rows)=>{
    if(process.argv.includes('--details')){
      for(const row of rows)console.log('METHOD '+JSON.stringify({host,...row}));
    }
  };
  report('offline',offline);
  const holes=await page.evaluate(async cad=>{
    const results=[];
    for(const key of ['ream','helix_bore','spot','drill']){
      const part=emptyWorkpiece(key,virtualProfile('xyz'),standardLibrary('xyz'),true);
      part.cad=cad;
      const picks={method:key,ids:['H1']};
      const item=newToolpathDraft(part,cad,null,key,methodDraftSettings(part,key,picks));
      const op=await applyToolpathEdit(part,{kind:'draft',item});
      await nativeCall('plan',part);
      results.push([key,part.tools.find(t=>t.id===op.tool).diameter_mm,op.hole_edges]);
    }
    return results;
  },BINDINGS_CAD);
  expect(holes).toEqual([['ream',6,['H1']],['helix_bore',4,['H1']],['spot',3,['H1']],['drill',6,['H1']]]);
  const data=h.tempDir();
  cleanup(()=>h.fs.rmSync(data,{recursive:true,force:true}));
  const server=await h.serve(data);
  cleanup(()=>server.close());
  await page.context().setOffline(false);
  await page.goto(server.url);
  const desktop=await page.evaluate(exercise,true);
  expect(desktop.filter(r=>r.error)).toEqual([]);
  expect(desktop.map(r=>r.key).sort()).toEqual(['mesh_adaptive','mesh_steep_shallow']);
  report('desktop',desktop);
  expect(page.errors).toEqual([]);
  return offline.length+' offline milling drafts, four CAD opening sizes and two native strategies passed.';
});
