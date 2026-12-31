'use strict';
// Exercise the shipped viewer directly. Inspect pixels outside the 100 mm
// plate so that the object color and lighting cannot masquerade as shadows.
const h=require('./harness.cjs');
const {expect}=h;
h.run(async({cleanup})=>{
  const browser=await h.launch();cleanup(()=>browser.close());
  const page=await h.newPage(browser,{viewport:{width:800,height:700}});
  const errors=[];
  page.on('console',m=>{if(m.type()==='error'&&/shader|framebuffer/i.test(m.text()))errors.push(m.text());});
  await page.setContent(h.fs.readFileSync(h.path.join(h.ROOT,'dist/Open-JCAM-Setup.html'),'utf8'));
  const result=await page.evaluate(async cad=>{
    const host=document.createElement('div');
    host.style.cssText='position:fixed;top:0;left:0;width:512px;height:512px';
    document.body.append(host);
    const setup={id:'A',model_axes:[[1,0,0],[0,1,0],[0,0,1]],model_origin_mm:[0,0,12]};
    const update=(view,opts)=>view.update(cad,setup,[],0,true,null,null,[],opts);
    const view=CAM_VIEW.factoryView(host,()=>{});
    update(view,{});
    await new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)));
    const canvas=host.querySelector('canvas');
    if(!canvas)throw Error('The WebGL shadow test requires a WebGL2 context');
    const copy=document.createElement('canvas');
    copy.width=copy.height=512;
    const ctx=copy.getContext('2d');
    function capture(){
      view.reset(true);
      ctx.clearRect(0,0,512,512);
      ctx.drawImage(canvas,0,0,512,512);
    }
    function alpha(x){
      const data=ctx.getImageData(x,252,1,8).data;
      let sum=0;
      for(let i=3;i<data.length;i+=4)sum+=data[i];
      return sum/8;
    }
    capture();
    // In plan view the fitted plate occupies X 33..479. The ambient
    // contact shadow extends to the left, the key light casts to the right.
    const samples=[alpha(17),alpha(29),alpha(494)];
    const tool={diameter_mm:10,flute_mm:12,stickout_mm:17,holder_diameter_mm:24,holder_length_mm:25};
    const event={side:'A',tool:'T1',component:'holder',body:'C1',severity:'collision',
      tip_mm:[45,18,0],point_mm:[42,25,19]};
    const bodies=[{id:'C1',kind:'clamp',min_mm:[20,25,18],max_mm:[40,45,21]}];
    update(view,{event,tool,bodies});view.focusEvent();
    const guard=[host.dataset.focus,host.dataset.event,host.dataset.tool];
    update(view,{tool,bodies,showFixtures:false,showTool:false});
    capture();
    const restored=[alpha(17),alpha(29),alpha(494)];
    view.dispose();
    const original=HTMLCanvasElement.prototype.getContext;
    let fallback;
    try{
      HTMLCanvasElement.prototype.getContext=()=>null;
      fallback=CAM_VIEW.factoryView(host,()=>{});
    }finally{HTMLCanvasElement.prototype.getContext=original;}
    update(fallback,{event,tool,bodies});fallback.focusEvent();
    const count=kind=>host.querySelectorAll('[data-shadow="'+kind+'"] polygon').length;
    const svg=[host.dataset.focus,count('ambient'),count('cast'),count('tool')];
    update(fallback,{event,tool,bodies,showFixtures:false,showTool:false});
    const hidden=[count('cast'),count('tool')];
    fallback.dispose();host.remove();
    return {samples,guard,restored,svg,hidden};
  },h.readJson('docs/demos/factory/two-side.cad.json'));
  expect(errors).toEqual([]);
  expect(page.errors).toEqual([]);
  expect(result.samples[1]-result.samples[0]).toBeGreaterThan(4);
  expect(result.samples[2]-result.samples[0]).toBeGreaterThan(30);
  expect(result.restored).toEqual(result.samples);
  expect(result.guard).toEqual(['event','collision','T1']);
  expect(result.svg).toEqual(['event',1,2,3]);
  expect(result.hidden).toEqual([1,0]);
});
