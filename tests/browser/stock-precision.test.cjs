'use strict';
const h=require('./harness.cjs');

h.run(async({cleanup})=>{
  const browser=await h.launch();
  cleanup(()=>browser.close());
  const page=await h.newPage(browser,{viewport:{width:1366,height:768}});
  await page.context().setOffline(true);
  await page.setContent(h.fs.readFileSync(h.path.join(h.ROOT,'dist/Open-JCAM-Setup.html'),'utf8'));
  // Compare complete vertex, normal and color buffers after direct seeking,
  // rewinding, and stepping through every material-changing NC block.
  for(const name of ['sleeve','xyzc-dual-twin-mill','arc']){
   const p=h.fixture(name+'.part.json');
   if(name==='arc')p.inspection_stock={min_mm:[-15,-15,-6],max_mm:[15,15,0]};
   await page.evaluate(p=>{cadTwinMode=true;treeSelection=null;openPart(p,0,'cad');},p);
   await page.locator('.twin-readout').waitFor({timeout:30000});
   const report=await page.evaluate(()=>{
    const slider=document.querySelector('[aria-label="模擬刀位"]');
    const {voxels}=twinCache.get(partDraft);
    const meshes=()=>{const m=[];liveView.volume.targets(m);return m;};
    function seek(i){slider.value=i;slider.dispatchEvent(new Event('input'));}
    function digest(){
      let sum=0,n=0;
      for(const {geometry:g} of meshes()){
        const data=g.getAttribute('position').data.array;
        for(let i=0;i<g.drawRange.count*6;i++){
          if(!Number.isFinite(data[i]))throw Error('invalid material vertex');
          sum=Math.imul(sum^(data[i]*1e6|0),16777619);n++;
        }
      }
      return [n,sum];
    }
    const blank=digest();
    seek(slider.max);
    const final=digest();
    seek(0);
    const reset=digest();
    const steps=[...new Set(voxels.frames.map(f=>f[0]))];
    const version=()=>meshes().map(m=>m.geometry.getAttribute('position').data.version);
    const a=version();
    seek(steps[0]);
    const b=version();
    for(const step of steps.slice(1))seek(step);
    return {blank,reset,final,incremental:digest(),cached:b.filter((v,i)=>v===a[i]).length,size:voxels.size};
   });
   h.expect(report.size).toEqual(name==='arc'?[192,192,39]:[102,102,144]);
   h.expect(report.reset).toEqual(report.blank);
   h.expect(report.final).toEqual(report.incremental);
   h.expect(report.final).not.toEqual(report.blank);
   if(name==='arc')h.expect(report.cached).toBeGreaterThan(0);
  }
  h.expect(page.errors).toEqual([]);
  return 'Refined grids and incremental solid playback agree after seek and rewind.';
});
