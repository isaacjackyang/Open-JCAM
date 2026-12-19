// Exercise the offline viewer with real controller readback and dual-channel reports.
'use strict';
const h=require('./harness.cjs');
const {expect}=h;

h.run(async ({cleanup})=>{
  const browser=await h.launch();
  cleanup(()=>browser.close());
  const page=await h.newPage(browser,{viewport:{width:1440,height:900}});
  await page.context().setOffline(true);
  await page.setContent(h.fs.readFileSync(h.path.join(h.ROOT,'dist/Open-JCAM-Setup.html'),'utf8'));
  await page.evaluate(()=>{
    const view=CAM_VIEW;
    CAM_VIEW={...view,twinStage:(host,options)=>{
      const api=view.twinStage(host,options),set=api.setState;
      window.grid=options.voxelGrid;
      window.models=options.toolGeometries;
      api.setState=state=>{window.pose=state;set(state);};
      return api;
    }};
  });
  const slider=page.getByLabel('模擬刀位');
  const readout=page.locator('.twin-readout');
  const open=async part=>{
    await page.evaluate(p=>{treeSelection=null;cadTwinMode=true;openPart(p,0,'cad');},part);
    await expect(slider).toBeVisible({timeout:30000});
  };
  const seek=async i=>slider.fill(String(i));
  const removal=()=>page.evaluate(()=>{
    const counts={};
    for(const id of grid.owners)if(id>=0)counts[id]=(counts[id]??0)+1;
    return counts;
  });
  const axis=async (peer=false)=>page.evaluate(second=>(second?pose.peer:pose).toolPose.slice(8,11)
    .map(v=>Math.abs(v)<1e-8?0:v),peer);
  const end=async()=>seek(await slider.getAttribute('max'));
  for(const name of ['xzc-sleeve','sleeve']){
    const p=h.fixture(name+'.part.json'),front=name==='sleeve';
    if(front)p.tools.find(t=>t.role==='live_radial').mount_side='front';
    await open(p);
    const steps=await page.evaluate(()=>['bolt','wrap'].map(op=>twinCache.get(partDraft).plan.trace.findIndex(row=>row.op===op)));
    await seek(steps[0]);
    await expect(readout).toContainText('軸向動力刀 +Z');
    expect(await axis()).toEqual([0,0,1]);
    await seek(steps[1]);
    expect(await axis()).toEqual([front?-1:1,0,0]);
    await expect(readout).toContainText('徑向動力刀 '+(front?'−X':'+X'));
    await expect(page.getByText('動力刀主軸外觀為示意，未納入干涉檢查。')).toBeVisible();
    expect(await page.evaluate(()=>models.filter(m=>m.headTriangles.length).map(m=>m.id))).toEqual(['T2','T3']);
    await end();
    expect(Object.keys(await removal())).toHaveLength(3);
    await seek(0);
    expect(await removal()).toEqual({});
  }
  for(const name of ['dual-turn-mill','xyzc-dual-twin-mill']){
    const p=h.fixture(name+'.part.json');
    await open(p);
    const camera=page.getByLabel('實體模擬 視角');
    await camera.selectOption('millTurn');
    await expect(camera).toHaveValue('millTurn');
    await expect(readout).toContainText('CH2');
    expect(await axis(true)).toEqual(name==='dual-turn-mill'?[0,0,1]:[-1,0,0]);
    await end();
    const expected=await page.evaluate(()=>{
      const {voxels}=twinCache.get(partDraft),counts=[0,0];
      voxels.frames.forEach(([,ids],i)=>{counts[voxels.cuts[voxels.eventPasses[i]].channel-1]+=ids.length;});
      return counts;
    });
    expect(Math.min(...expected)).toBeGreaterThan(0);
    expect(Object.values(await removal())).toEqual(expected);
    await seek(0);
    expect(await removal()).toEqual({});
  }
  await open(h.fixture('sleeve-collision.part.json'));
  await page.locator('.sim-events .twin-hit').first().click();
  expect(await page.evaluate(()=>pose.holderHit && pose.bodyHits.has('jaw3'))).toBe(true);
  await seek(0);
  expect(await page.evaluate(()=>pose.bodyHits.size)).toBe(0);

  // Fine preview remains inspectable even when the project has contact.
  const conflict=h.fixture('xyzc-dual-twin-mill.part.json');
  conflict.dual_channels[0].clearance_mm=30;
  await open(conflict);
  const contact=page.locator('.sim-events .twin-hit').filter({hasText:'通道間干涉'}).first();
  await expect(contact).toContainText('face / flat');
  await contact.click();
  expect(await page.evaluate(()=>pose.toolHit && pose.peer.toolHit && !!twinCache.get(partDraft).voxels)).toBe(true);
  // Simulate a failed preview only. The fallback must still run a real
  // inspection, and must never silently replace an imported program.
  await page.evaluate(()=>{
    const call=nativeCall;
    nativeCall=(cmd,...args)=>cmd==='replay-nc'?Promise.reject(Error('preview unavailable')):call(cmd,...args);
  });
  await open(conflict);
  await expect(page.getByText('僅顯示規劃軌跡與初始毛坯，無逐刀去料資料。')).toBeVisible();
  await contact.click();
  expect(await page.evaluate(()=>pose.toolHit && pose.peer.toolHit && !twinCache.get(partDraft).replay)).toBe(true);
  await page.getByRole('tab',{name:'逐條細節'}).click();
  await expect(page.locator('.twin-details')).toContainText('未計算');
  expect(await page.evaluate(async()=>{
    try{await loadTwin(partDraft,{step(){}},'external program');return false;}
    catch(error){return error.message==='preview unavailable';}
  })).toBe(true);
  expect(page.errors).toEqual([]);
  return 'Mill-turn live axes, removal and rewind, dual channels and collision inspection passed.';
});
