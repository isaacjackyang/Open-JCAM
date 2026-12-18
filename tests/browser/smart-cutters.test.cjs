'use strict';
const h=require('./harness.cjs');
const {featureModel}=require('./models.cjs');
const {expect}=h;
const {pathToFileURL}=require('node:url');
h.run(async({cleanup})=>{
  const browser=await h.launch();
  cleanup(()=>browser.close());
  const page=await h.newPage(browser,{viewport:{width:1450,height:930}});
  await page.context().setOffline(true);
  await page.goto(pathToFileURL(h.path.join(h.ROOT,'dist/Open-JCAM-Setup.html')).href);
  const button=name=>page.getByRole('button',{name,exact:true});
  const wait={timeout:90000};
  const preset={material_id:'6061-T6',speed_mode:'rpm',speed:2800,feed_mode:'minute',feed:240,
    entry_feed_mm_min:70,down_mm:1,step_mm:1,corner_slowdown:{angle_deg:30,min_feed_percent:50,distance_mm:1}};
  await button('新增工件專案').click();
  await page.getByLabel('工件專案名稱').fill('Smart tools');
  await page.getByLabel('專案機台').selectOption('virtual-xyz');
  await button('建立並切換工件').click();
  await button('開啟斜面板範例').click();
  const candidates=await page.evaluate(preset=>{
    partDraft.material_id=preset.material_id;
    const tool=(slot,role,type,dia,props={})=>({...newProjectTool(partDraft,role,dia,slot),cutter_type:type,...props});
    partDraft.tools=[
      tool(1,'flat','face_mill',16),
      tool(2,'flat','end_mill',6,{flute_mm:2}),
      tool(3,'flat','end_mill',6,{remaining_min:0}),
      tool(4,'flat','end_mill',4,{remaining_min:180}),
      tool(5,'flat','end_mill',4,{remaining_min:120,presets:[preset]}),
      tool(6,'flat','end_mill',4,{remaining_min:30,presets:[preset]}),
      tool(7,'ball','ball_mill',4,{remaining_min:100}),
      tool(8,'ball','ball_mill',4,{remaining_min:150}),
    ];
    partTicket++;render();
    return rankedCutters(partDraft,['mesh_rough'],3).map(t=>t.slot);
  },preset);
  expect(candidates).toEqual([5,6,4,2]);
  await button('自動加工').click();
  const dialog=page.locator('dialog.auto-machining'),apply=dialog.locator('.actions .primary');
  await dialog.locator('.auto-rows button, .auto-outcome .error').first().waitFor(wait);
  h.assert(!(await dialog.locator('.error').count()),await dialog.innerText());
  await expect(apply).toBeEnabled(wait);
  await expect(dialog.locator('.auto-tool-data')).toContainText('已套用材料配方');
  await expect(dialog.locator('.auto-tool-data')).toContainText('加工後剩餘');
  await expect(dialog.locator('.auto-tool-data')).toContainText('S2800 · F240');
  const policy=dialog.locator('.auto-corner-policy select');
  await expect(policy).toHaveValue('tool');
  await expect(dialog.locator('.auto-corner-summary')).toContainText('本批 1 道');
  await policy.selectOption('off');
  await expect(apply).toBeEnabled(wait);
  await expect(dialog.locator('.auto-corner-summary')).toHaveCount(0);
  await policy.selectOption('tool');
  await expect(apply).toBeEnabled(wait);
  await expect(dialog.locator('.auto-corner-summary')).toContainText('本批 1 道');
  const slots=await dialog.getByLabel('全程刀具',{exact:true}).locator('option').evaluateAll(options=>options.map(o=>o.value));
  expect(slots).not.toContain('T1');
  expect(slots).not.toContain('T3');
  if(process.env.SMART_TOOL_EVIDENCE)await dialog.screenshot({path:h.path.join(process.env.SMART_TOOL_EVIDENCE,'smart-tools.png')});
  await apply.click();
  const part=JSON.parse(await h.download(page,()=>button('儲存工件專案').click()));
  expect(part.operations.map(op=>op.tool)).toEqual(['T5','T8','T8']);
  expect(part.operations[0]).toMatchObject({manual_cutting:true,corner_slowdown:preset.corner_slowdown,
    job:{spindle_rpm:2800,feed_mm_min:240,entry_feed_mm_min:70,parameters:{down:1,step:1}}});
  const nc=h.engine(['post'],part).nc;
  expect(nc).toContain('S2800');
  expect(nc).toContain('F240.');
  expect(h.engine(['verify'],{project:part,nc}).lines).toBeGreaterThan(0);

  const {cutters,depth,feeds,missing,material,holes}=await page.evaluate(async({cad,preset})=>{
    const holes=newMillPart('holes'),s=holes.setups[0];
    s.model_origin_mm=[0,0,0];
    holes.cad=cad;
    holes.tool_library_name='Managed';
    holes.material_id=preset.material_id;
    const picks=featureProposals(recognizeCadFeatures(cad,s)).filter(p=>p.holes?.[0].kind==='counterbore');
    const drill=(slot,type,dia,more={})=>({...newProjectTool(holes,'drill',dia,slot),
      cutter_type:type,flute_mm:22,stickout_mm:30,...more});
    holes.tools=[drill(1,'spot_drill',6),drill(2,'twist_drill',6,{remaining_min:0}),drill(3,'reamer',10)];
    let missing='';
    try {await featureOperations(cad,holes,s,picks,true,false);}catch(e){missing=e.message;}
    holes.tools.push(drill(4,'twist_drill',6,{flute_mm:8}),drill(5,'twist_drill',6,{point_angle_deg:140,presets:[preset]}),
      drill(6,'counterbore',10),drill(7,'twist_drill',6));
    await featureOperations(cad,holes,s,picks,true,false);
    const material=rankedCutters({...holes,material_id:'other'},['drill'],10).map(t=>t.slot);
    const plan=await nativeCall('plan',holes);
    return {holes,missing,cutters:holes.operations.map(op=>op.tool),depth:holes.operations[0].job.parameters.depth,
      feeds:plan.operations[0].job.entry_feed_mm_min,material};
  },{cad:featureModel(),preset});
  expect(missing).toContain('剩餘壽命');
  expect(cutters).toEqual(['T5','T6']);
  expect(material).toEqual([5,7,4]);
  expect(depth).toEqual(+(10.5+3/Math.tan(70*Math.PI/180)).toFixed(3));
  expect(feeds).toBe(240);
  const holesNc=h.engine(['post'],holes).nc;
  expect(h.engine(['verify'],{project:holes,nc:holesNc}).lines).toBeGreaterThan(0);
  expect(page.errors).toEqual([]);
  return 'Smart cutter selection checked reach, stock, material preset, remaining life, specialized drills, point angle, NC and readback.';
});
