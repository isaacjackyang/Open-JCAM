// Real workbench file chooser, conflict preview, downloads, native planner and NC.
'use strict';
const h=require('./harness.cjs');
const {pathToFileURL}=require('node:url');
const {expect}=h;
h.run(async({cleanup})=>{
  const browser=await h.launch();
  cleanup(()=>browser.close());
  const p=await h.newPage(browser,{viewport:{width:1400,height:850}});
  await p.context().setOffline(true);
  p.on('dialog',d=>d.accept());
  await p.goto(pathToFileURL(h.path.join(h.ROOT,'dist/Open-JCAM-Setup.html')).href);
  await h.stage(p,'刀具');
  const initial=await p.evaluate(()=>partDraft);
  const mapped=await p.evaluate(()=>{
    const part={...partDraft,tools:[],machine:{...partDraft.machine,magazine_capacity:99}};
    const tools=Object.entries(CAM_CUTTERS).filter(([,c])=>!['turn','live_axial','live_radial'].includes(c.role))
      .map(([type,{role,fields}],i)=>{
        const t={id:'T'+(i+1),slot:i+1,cutter_type:type,role,diameter_mm:10,flute_mm:12,
          stickout_mm:24,holder_diameter_mm:35,holder_length_mm:50,overall_length_mm:52,
          brand:'Demo',model:'A-1',substrate:'carbide',flutes:3,shank_diameter_mm:10};
        if(role==='t_slot')Object.assign(t,{head_thickness_mm:3,neck_diameter_mm:5});
        if(role==='bull')t.corner_radius_mm=1;
        if(role==='v')Object.assign(t,{v_angle_deg:90,tip_radius_mm:0.25});
        if(role==='drill')t.point_angle_deg=118;
        if(type==='indexable_mill')Object.assign(t,{insert_code:'A12',insert_grade:'Test',insert_edge:2,insert_edges:4});
        const values={pitch_mm:1.25,taper_deg:5,neck_mm:4,width_mm:2,flank_deg:15,
          profile_radius_mm:type==='corner_round'?2:15};
        if(fields.length)t.special=Object.fromEntries(fields.map(k=>[k,values[k]]));
        return t;
      });
    const rows=tools.map(t=>cutterExchange.encode(t,false,[]));
    const source=cutterExchange.read(cutterExchange.render(rows,false),false);
    const mapping=Object.fromEntries(cutterExchange.columns.map(col=>[col[0],cutterExchange.findColumn(source.headers,col)]));
    const result=cutterExchange.prepare(source,{mapping,skip:new Set()},part);
    const fusion=tools.filter(t=>['end_mill','face_mill','ball_mill','bull_mill','twist_drill','spot_drill','reamer'].includes(t.cutter_type));
    const json=cutterExchange.render(fusion.map(t=>cutterExchange.encode(t,true,[])),true);
    const decoded=cutterExchange.prepare(cutterExchange.read(json,true),{skip:new Set()},part);
    return {tools,fusion,csv:result.map(r=>r.tool??r.error),json:decoded.map(r=>r.tool??r.error)};
  });
  expect(mapped.csv).toEqual(mapped.tools);
  expect(mapped.json).toEqual(mapped.fusion);
  const open=()=>p.getByRole('button',{name:'刀庫交換',exact:true}).click();
  const dialog=p.getByRole('dialog',{name:'刀庫交換'}), field=name=>dialog.getByLabel(name,{exact:true});
  const input=field('刀庫檔案'), report=dialog.getByRole('status');
  const apply=dialog.getByRole('button',{name:'合併刀具'}), cancel=dialog.getByRole('button',{name:'取消'});
  const download=()=>h.download(p,()=>dialog.getByRole('button',{name:'下載刀庫'}).click());
  const csv='\uFEFFTYPE;Tool size;LCF;RE;T;PRODUCT-ID;VENDOR;NOF;BMC;OAL;DCONMS;COATING\r\n'+
    'bull_mill;8;12;0.8;T1;"BX;""8""";Fixture;4;carbide;72;8;AlTiN\r\n'+
    'end_mill;6;3;;8;=1+2;Other;3;hss;50;6;\r\n'+
    'alien;3;10;;9;Y;Unsupported;1;hss;20;3;';
  await open();
  await input.setInputFiles(h.file('bad.csv','TYPE,DC\n"bad,3'));
  await expect(report).toContainText('CSV 格式錯誤');
  await expect(apply).toBeDisabled();
  await input.setInputFiles(h.file('catalog.csv',csv));
  await dialog.locator('summary').click();
  await field('刀徑 · DC').selectOption('1');
  await field('刃長 · LCF').selectOption('1');
  await expect(report).toContainText('不可重複對應');
  await field('刃長 · LCF').selectOption('2');
  await dialog.locator('summary').click();
  await field('CSV 缺少單位').selectOption('mm');
  await field('缺少伸出量 (mm)').fill('23');
  await field('缺少刀柄外徑 (mm)').fill('32');
  await field('缺少刀柄長度 (mm)').fill('40');
  expect(await field('缺少刀柄長度 (mm)').evaluate(input=>input.parentElement.offsetHeight)).toBeLessThan(95);
  await expect(report).toContainText('已選 1 筆');
  await expect(dialog).toContainText('T1 已占用');
  await field('刀位衝突').selectOption('auto');
  await expect(report).toContainText('已選 2 筆');
  await expect(report).toContainText('無法使用 1 筆');
  await field('選取第 2 筆').uncheck();
  await expect(report).toContainText('已選 1 筆');
  await field('選取第 2 筆').check();
  if(process.env.EXCHANGE_EVIDENCE)await dialog.screenshot({path:h.path.join(process.env.EXCHANGE_EVIDENCE,'tool-exchange.png')});
  expect(await p.evaluate(()=>partDraft)).toEqual(initial);
  await apply.click();
  await expect(dialog).toHaveCount(0,{timeout:60000});
  const merged=await p.evaluate(()=>partDraft);
  expect(merged.tools.slice(0,initial.tools.length)).toEqual(initial.tools);
  expect(merged.operations).toEqual(initial.operations);
  expect(merged.tools.at(-2)).toMatchObject({role:'bull',cutter_type:'bull_mill',brand:'Fixture',model:'BX;"8"',
    diameter_mm:8,coating:'AlTiN',shank_diameter_mm:8,overall_length_mm:72,corner_radius_mm:0.8,stickout_mm:23});
  expect(merged.tools.at(-2).slot).not.toBe(1);
  await open();
  const f={version:25,data:[{type:'ball end mill',unit:'inches',vendor:'Example','product-id':'E-1',BMC:'hss',
    'post-process':{number:9},geometry:{HAND:true,LCF:0.5,LB:1.25,DC:0.25,SFDM:0.25,OAL:2,NOF:3},
    holder:{unit:'millimeters',segments:[{height:10,'lower-diameter':16,'upper-diameter':16},
      {height:25,'lower-diameter':30,'upper-diameter':30}]},'start-values':{presets:[{n:42}]}}]};
  f.data.push({...f.data[0],type:'unsupported'});
  f.data.push({...f.data[0],unit:'furlong'});
  await input.setInputFiles(h.file('f.json',f));
  await expect(report).toContainText('已選 1 筆');
  await expect(report).toContainText('無法使用 2 筆');
  await expect(dialog).toContainText('未匯入切削配方');
  await cancel.click();
  expect(await p.evaluate(()=>partDraft)).toEqual(merged);
  await open();
  await input.setInputFiles(h.file('f.json',f));
  await expect(report).toContainText('已選 1 筆');
  await apply.click();
  await expect(dialog).toHaveCount(0,{timeout:60000});
  const added=await p.evaluate(()=>partDraft);
  expect(added.tools.at(-1)).toMatchObject({slot:9,cutter_type:'ball_mill',flute_mm:12.7,diameter_mm:6.35,
    stickout_mm:31.75,holder_length_mm:35,holder_diameter_mm:30,holder_front_step:{length_mm:10,diameter_mm:16}});
  expect(added.tools.at(-1).presets).toBeUndefined();
  await open();
  const mode=field('交換方式');
  await mode.selectOption('csv');
  const vendor=await download();
  expect(vendor.toString()).toContain('"\'=1+2"');
  await mode.selectOption('fusion');
  const saved=await download(), exported=JSON.parse(saved.toString());
  expect(exported.data.at(-1)).toMatchObject({type:'ball end mill',unit:'millimeters',vendor:'Example',
    geometry:{DC:6.35,NOF:3,LB:31.75},'post-process':{number:9}});
  await mode.selectOption('import');
  await input.setInputFiles(h.file('roundtrip.json',saved));
  await field('刀位衝突').selectOption('auto');
  await expect(report).toContainText('無法使用 0 筆');
  await input.setInputFiles(h.file('roundtrip.csv',vendor));
  await expect(dialog.locator('summary')).toBeVisible();
  await expect(field('刀位衝突')).toHaveValue('skip');
  await field('刀位衝突').selectOption('auto');
  await expect(report).toContainText('無法使用 0 筆');
  await cancel.click();
  expect(await p.evaluate(()=>partDraft)).toEqual(added);
  const before=await p.evaluate(async part=>(await nativeCall('post',part)).nc,initial);
  const after=await p.evaluate(async part=>(await nativeCall('post',part)).nc,added);
  expect(after).toBe(before);
  expect(h.engine(['post'],added).nc).toEqual(after);
  expect(p.errors).toEqual([]);
  return mapped.csv.length+' CSV and '+mapped.json.length+' Fusion cutter round trips, CSV mapping, slot conflicts, inches, mixed-unit assemblies, rejected rows, cancellation, downloads and unchanged NC passed.';
});
