// From an empty virtual milling machine to a saved, checked NC program.
'use strict';
const h=require('./harness.cjs');
const {expect}=h;

h.run(async({cleanup})=>{
  const browser=await h.launch();
  cleanup(()=>browser.close());
  const page=await h.newPage(browser,{viewport:{width:1440,height:900}});
  page.setDefaultTimeout(15000);
  page.on('dialog',d=>d.accept());
  await page.context().setOffline(true);
  await page.setContent(h.fs.readFileSync(h.path.join(h.ROOT,'dist/Open-JCAM-Setup.html'),'utf8'));
  const btn=name=>page.getByRole('button',{name,exact:true});
  const field=name=>page.getByLabel(name,{exact:true});
  const save=async()=>JSON.parse(await h.download(page,()=>btn('儲存工件專案').click()));
  const open=async arch=>{
    await btn('新增工件專案').click();
    await field('工件專案名稱').fill('Mill '+arch);
    await page.getByLabel('專案機台').selectOption('virtual-'+arch);
    await btn('建立並切換工件').click();
    await expect(page.getByRole('heading',{name:'Mill '+arch,exact:true})).toBeVisible();
  };
  const choices=await page.evaluate(()=>Object.fromEntries(['xyz','xyz_a','sim_a','xyz_ac','sim_ac'].map(a=>{
    const part=emptyWorkpiece(a,virtualProfile(a),standardLibrary('xyz'),true);
    return [a,[...new Set(treeMethodChoices(part).map(([,m])=>m.machine))].sort()];
  })));
  expect(choices).toEqual({
    xyz:['xyz'],xyz_a:['xyz','xyz_a'],sim_a:['sim_a','xyz','xyz_a'],
    xyz_ac:['xyz','xyz_a','xyz_ac'],sim_ac:['sim_a','sim_ac','xyz','xyz_a','xyz_ac']
  });

  await open('xyz');
  await h.stage(page,'設定');
  await field('毛坯長 X mm').fill('0');
  await h.stage(page,'工序');
  await expect(field('毛坯長 X mm')).toBeVisible();
  await field('毛坯長 X mm').fill('62');
  expect((await save()).inspection_stock.max_mm).toEqual([52,15,0]);
  await field('毛坯寬 Y mm').fill('32');
  await h.stage(page,'工序');
  await expect(page.locator('.mill-workbench strong')).toHaveText('62 × 32 × 10 mm');
  // Check the rendered digits, including holes after the first one. A canvas
  // fillStyle left by a label used to hide the next digit against its hole.
  const contrast=await page.evaluate(()=>{
    const canvas=document.createElement('canvas');
    canvas.style.cssText='position:fixed;width:482px;height:288px';
    document.body.append(canvas);
    const ctx=canvas.getContext('2d',{willReadFrequently:true});
    const light=v=>v<=10?v/3294.6:((v/255+.055)/1.055)**2.4;
    function ratio(x,y){
      const d=devicePixelRatio;
      const pixels=ctx.getImageData((x-5)*d,(y-5)*d,10*d,10*d).data;
      let min=1,max=0;
      for(let k=0;k<pixels.length;k+=4){
        const l=.2126*light(pixels[k])+.7152*light(pixels[k+1])+.0722*light(pixels[k+2]);
        min=Math.min(min,l);max=Math.max(max,l);
      }
      return (max+.05)/(min+.05);
    }
    // 10 px/mm. Large holes have centered numbers, small ones have labels above.
    const result=[3,1].map(dia=>{
      drawMillStock(canvas,{min_mm:[0,0],max_mm:[40,20]},[[5,15],[15,15],[25,15]],'drill',dia);
      return [100,200,300].map(x=>ratio(x,dia===3?100:86));
    });
    canvas.remove();
    return result;
  });
  console.log('Hole number contrast (centered, above):',contrast);
  for(const ratio of contrast.flat())expect(ratio).toBeGreaterThanOrEqual(4.5);
  await expect(btn('建立銑削草稿')).toBeDisabled();
  await page.locator('.mill-plan canvas').click();
  await expect(btn('移除孔位 1')).toBeVisible();
  await btn('移除末點').click();
  for(const a of ['0','15','52']){
    await field('X mm').fill(a);
    await btn('加入孔位').click();
  }
  await expect(btn('建立銑削草稿')).toBeDisabled();
  await btn('移除孔位 3').click();
  await page.getByLabel('銑削工法').selectOption('peck');
  await field('切深 mm').fill('5');
  await btn('建立銑削草稿').click();
  await btn('計算刀路').click();
  await expect(page.locator('#status')).toContainText('已計算 OP1 的刀路',{timeout:30000});
  const part=await save();
  expect(part.operations[0].job.parameters.holes).toEqual([[0,0],[15,0]]);
  expect(part.operations[0].job.parameters.depth).toBe(5);
  expect(part.operations[0].tool).toBe('T4');
  expect(part.inspection_stock.max_mm).toEqual([52,17,0]);
  await h.stage(page,'模擬');
  await expect(field('模擬刀位')).toBeVisible({timeout:30000});
  await h.stage(page,'輸出');
  const post=btn('回讀並匯出整件 NC');
  await expect(post).toBeEnabled({timeout:30000});
  const nc=String(await h.download(page,()=>post.click()));
  h.assert(nc.includes('G1') && nc.includes('M2'),'checked drilling program');
  await btn('B 車床').click();
  await btn('A 銑床 3–5 軸').click();
  expect((await save()).operations).toEqual(part.operations);

  await open('sim_ac');
  await h.stage(page,'設定');
  const select=field('整件後處理');
  await expect(select.locator('[value=grbl]')).toHaveCount(0);
  await select.selectOption('siemens');
  expect((await save()).machine.tcp).toBe('siemens_840d_traori');
  await h.stage(page,'工序');
  await page.getByLabel('銑削工法').selectOption('face');
  await field('切深 mm').fill('0.5');
  await btn('建立銑削草稿').click();
  await btn('計算刀路').click();
  await expect(page.locator('#status')).toContainText('已計算 OP1 的刀路',{timeout:30000});
  const face=(await save()).operations[0].job;
  expect(face.parameters.face_origin).toEqual([-10,-15]);
  expect(face.parameters.width).toBe(30);
  expect(face.parameters.length).toBe(60);
  expect(face.post).toBe('siemens');
  await h.stage(page,'設定');
  await expect(select.locator('[value=fanuc]')).toHaveCount(0);
  await select.selectOption('mitsubishi');
  const changed=await save();
  expect(changed.machine.tcp).toBe('mitsubishi_m800v_type1');
  expect(changed.operations[0].job.post).toBe('mitsubishi');
  await h.stage(page,'工序');
  await btn('五軸空間修邊').click();
  await btn('計算刀路').click();
  await expect(page.locator('#status')).toContainText('已計算 OP2 的刀路',{timeout:12000});
  await h.stage(page,'輸出');
  await expect(post).toBeEnabled({timeout:30000});
  const five=String(await h.download(page,()=>post.click()));
  h.assert(five.includes('G43.4'),'Mitsubishi TCP output');

  // The small layout moves the parameter editor into a drawer.
  await page.setViewportSize({width:920,height:800});
  await open('xyz_a');
  await expect(btn('3+1 分度鑽孔')).toBeVisible();
  await expect(btn('四軸圓柱包覆')).toHaveCount(0);
  await btn('加工參數').click();
  await page.getByLabel('銑削工法').selectOption('slot');
  await field('槽中心線長 mm').fill('28');
  await btn('建立銑削草稿').click();
  await btn('模型視圖').click();
  await expect(field('方料俯視圖')).toBeVisible();
  await btn('加工參數').click();
  await btn('計算刀路').click();
  await expect(page.locator('#status')).toContainText('已計算 OP1 的刀路',{timeout:30000});
  const slot=(await save()).operations[0].job.parameters;
  expect(slot.length).toBe(28);
  expect(slot.channel).toBe(slot.dia);
  expect(page.errors).toEqual([]);
  return 'Milling stock, peck drilling, face milling, slotting, profile restrictions and verified TCP output passed.';
});
