'use strict';
const h=require('./harness.cjs');
const {expect}=h;

h.run(async({cleanup})=>{
  const browser=await h.launch();
  cleanup(()=>browser.close());
  const page=await h.newPage(browser,{viewport:{width:1536,height:1000}});
  page.setDefaultTimeout(20000);
  await page.setContent(h.fs.readFileSync(h.path.join(h.ROOT,"dist/Open-JCAM-Setup.html"),"utf8"));
  const button=name=>page.getByRole('button',{name,exact:true});
  await button("製造中心").click();
  await page.locator('[data-tab="nc"]').click();
  const save=button("下載已回讀 NC"),editor=page.locator('.nc-source textarea');
  const slider=page.locator('.nc-view input[type=range]');
  await expect(save).toBeDisabled();
  await button("產生並回讀 NC").click();
  await expect(save).toBeEnabled({timeout:60000});
  const raw=await editor.inputValue();
  const bytes=await h.download(page,()=>save.click());
  expect(bytes.toString()).toBe(raw);
  await slider.fill('4');
  expect(await editor.evaluate(x=>x.value.slice(x.selectionStart,x.selectionEnd))).toContain("G1 X30");
  await editor.evaluate(x=>{
    const start=x.value.indexOf("G1 X2");
    x.focus();x.setSelectionRange(start,start);x.dispatchEvent(new Event("click"));
  });
  await expect(slider).toHaveValue("1");
  const plot=page.locator('.nc-view canvas');
  const segment=await plot.evaluate(canvas=>{
    const {width,height}=canvas;
    const pixels=canvas.getContext('2d').getImageData(0,0,width,height).data;
    for(let i=0;i<pixels.length;i+=4) {
      if(pixels[i]===90&&pixels[i+1]===225&&pixels[i+2]===189)
        return {x:i/4%width*canvas.clientWidth/width,y:Math.floor(i/4/width)*canvas.clientHeight/height};
    }
    throw Error('No visible cutting segment');
  });
  await plot.click({position:segment});
  await expect(slider).not.toHaveValue("1");
  const selectedLine=await editor.evaluate(x=>x.value.slice(0,x.selectionStart).split('\n').length);
  await expect(page.locator('.nc-position')).toContainText("L"+selectedLine+" ·");
  await editor.fill(raw.replace("X30.000","X31.000"));
  await expect(save).toBeDisabled();
  await expect(slider).toBeDisabled();
  await button("下一處差異").click();
  await expect(page.locator('.nc-compare code')).toContainText('X30.000');
  await button("比對工序與回讀").click();
  await expect(page.locator('.nc-verdict')).toHaveAttribute('data-kind','bad',{timeout:30000});
  await expect(save).toBeDisabled();
  await button("獨立回放").click();
  await expect(slider).toBeEnabled({timeout:30000});
  await expect(save).toBeDisabled();
  page.once('dialog',d=>d.accept());
  await button("還原產生的程式").click();
  expect(await editor.inputValue()).toBe(raw);
  await expect(save).toBeDisabled();
  await button("比對工序與回讀").click();
  await expect(save).toBeEnabled({timeout:30000});
  expect(page.errors).toEqual([]);
  return 'NC editor line sync, read-back, edits, preview and export gate passed';
});
