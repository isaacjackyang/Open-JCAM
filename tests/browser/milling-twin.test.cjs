// The table, stock, tool and telemetry must share one machine pose.
'use strict';
const h=require('./harness.cjs');
const {expect}=h;

h.run(async ({cleanup})=>{
  const browser=await h.launch();
  cleanup(()=>browser.close());
  const page=await h.newPage(browser,{viewport:{width:1440,height:900}});
  await page.setContent(h.fs.readFileSync(h.path.join(h.ROOT,'dist/Open-JCAM-Setup.html'),'utf8'));
  await page.evaluate(()=>{
    const view=CAM_VIEW,telemetry=telemetryPanel;
    telemetryPanel=(host,trace,indices,tipAt)=>{
      window.measuredTip=tipAt;
      return telemetry(host,trace,indices,tipAt);
    };
    CAM_VIEW={...view,twinStage:(host,options)=>{
      const api=view.twinStage(host,options),set=api.setState;
      window.solids=options.staticParts;
      api.setState=state=>{window.pose=state;set(state);};
      return api;
    }};
  });
  for(const part of [h.readJson('docs/demos/arc-plate.part.json'),h.fixture('fourth-axis.part.json'),await page.evaluate(()=>indexedSideDemo())]){
    const model=part.machine.model;
    if(model==='xyz')part.machine.bodies.push({id:'slide',frame:'x_slide',min_mm:[32,5,-20],max_mm:[42,15,-14]});
    const before=JSON.stringify(part.machine);
    await page.evaluate(project=>{cadTwinMode=true;openPart(project,0,'cad');},part);
    const slider=page.getByLabel('模擬刀位');
    await expect(slider).toBeVisible({timeout:60000});
    const index=await page.evaluate(()=>twinCache.get(partDraft).plan.trace.findIndex(m=>
      partDraft.machine.model==='xyz'?Math.abs(m.q[0])>1:Math.abs(m.q[3])+Math.abs(m.q[4])>1));
    expect(index).toBeGreaterThan(0);
    await slider.fill(String(index));
    const result=await page.evaluate(i=>{
      const twin=twinCache.get(partDraft),move=twin.plan.trace[i];
      const table=rotaryTableFrame(partDraft);
      const q=move.q,axis=pose.machineMatrices.get(table);
      return {
        q,tool:pose.toolPose.slice(12,15),table:axis.slice(12,15),work:pose.workMatrix.slice(12,15),
        slide:pose.machineMatrices.get('x_slide')?.slice(12,15),
        tip:measuredTip(q,move),frame:solids.find(b=>b.id==='platter'||b.id==='table-base')?.frame,
        hasStock:!!(twin.voxels?.frames.length||twin.stock?.frames.length),machine:JSON.stringify(partDraft.machine),
      };
    },index);
    expect(result.frame).toBe(({xyz:'table',xyza:'table_a',xyzac:'table_ac'})[model]);
    expect(result.machine).toBe(before);
    expect(result.tool).toEqual([0,0,result.q[2]]);
    for(let i=0;i<2;i++){
      expect(result.table[i]).toBeCloseTo(-result.q[i]);
      expect(result.work[i]).toBeCloseTo(-result.q[i]);
    }
    expect(result.tip.every(Number.isFinite)).toBe(true);
    expect(result.hasStock).toBe(true);
    if(model==='xyz')expect(result.slide[0]).toBeCloseTo(-result.q[0]);
    const camera=page.getByLabel('實體模擬 視角');
    await camera.selectOption('mill');
    await expect(camera).toHaveValue('mill');
    await camera.selectOption('iso');
    await slider.fill('0');
  }
  h.assert(!page.errors.length,page.errors.join('\n'));
  return 'Milling twin machine frames, material removal, rotary telemetry and overview passed.';
});
