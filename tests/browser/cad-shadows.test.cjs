'use strict';
const h=require('./harness.cjs');
const {expect}=h;

h.run(async({cleanup})=>{
  const browser=await h.launch();cleanup(()=>browser.close());
  const page=await h.newPage(browser,{viewport:{width:1200,height:800}});
  await page.setContent(h.fs.readFileSync(h.path.join(h.ROOT,'dist/Open-JCAM-Setup.html'),'utf8'));
  const samples=await page.evaluate(()=>{
    const host=document.createElement('div');
    host.id='render-fixture';
    document.body.replaceChildren(host);
    const face=(id,w,h,z)=>{
      const a=[-w,-h,z],b=[w,-h,z],c=[w,h,z],d=[-w,h,z];
      return {id,surface:'plane',triangles_mm:[[a,b,c],[c,d,a]],rgb:[190,190,190]};
    };
    const part={kind:'step_topology',faces:[face('base',40,24,0)],edges:[],deflection_mm:.01};
    const occluder=face('pad',8,8,12);
    const view=cadPicker(host,part,'faces',[],ids=>{host.dataset.pick=ids.join();},
      {preset:'top',alt:Math.PI/2,yaw:-Math.PI/2},[occluder]);
    host.querySelector('.cad-frame-toggle input').click(); // keep axis annotations off the sampled pixels
    const canvas=host.querySelector('canvas'),ctx=canvas.getContext('2d');
    // The pad is on the upper side of the working surface. The cast shadow
    // extends +X. A close contact on the opposite side receives only AO.
    const span=Math.hypot(80,48,12),scale=(canvas.height-32)/span;
    const x=mm=>Math.floor(canvas.width/2+mm*scale);
    const read=mm=>ctx.getImageData(x(mm),canvas.height/2,1,1).data[0];
    const cast=read(12),ambient=read(-8.5),clear=read(-25);
    view.setScene([]);
    const absent=[read(12),read(-8.5)];
    view.setScene([occluder]);
    const restored=read(12);
    const projection=host.querySelector('select');
    projection.value='perspective';projection.onchange();
    const perspective=read(12);
    projection.value='orthographic';projection.onchange();
    return {cast,ambient,clear,absent,restored,perspective,x:x(12)/canvas.width};
  });
  expect(samples.cast).toBeLessThan(samples.clear-20);
  expect(samples.ambient).toBeLessThan(samples.clear-4);
  expect(samples.absent).toEqual([samples.clear,samples.clear]);
  expect(samples.restored).toBe(samples.cast);
  expect(samples.perspective).toBeLessThan(samples.clear-20);
  // A shadow must never pick like an actual model or change vertex IDs.
  const host=page.locator('#render-fixture'),bounds=await host.locator('canvas').boundingBox();
  await page.mouse.click(bounds.x+samples.x*bounds.width,bounds.y+bounds.height/2);
  await expect(host).toHaveAttribute('data-pick','base');
  expect(page.errors).toEqual([]);
});
