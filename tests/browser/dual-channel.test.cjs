'use strict';
const h = require('./harness.cjs');
const { expect } = h;

h.run(async ({ cleanup }) => {
  const browser = await h.launch();
  cleanup(() => browser.close());
  const page = await h.newPage(browser, { viewport:{width:1366,height:768} });
  await page.context().setOffline(true);
  await page.setContent(h.fs.readFileSync(h.path.join(h.ROOT,'dist/Open-JCAM-Setup.html'),'utf8'));
  const button = name => page.getByRole('button',{name,exact:true});
  const open = async part => {
    await page.evaluate(p=>{treeSelection=null;cadTwinMode=true;openPart(p,0,'cad');},part);
    await expect(page.locator('.twin-readout')).toBeVisible({timeout:30000});
  };
  for(const mode of ['turn','twin']){
    const part=h.fixture('xyzc-dual-'+mode+'-mill.part.json');
    delete part.dual_channels;
    await open(part);
    await button('雙通道加工').click();
    const dialog=page.getByRole('dialog');
    await dialog.getByRole('checkbox',{name:mode==='turn'?'車銑同切':'雙銑同切'}).check();
    await dialog.getByLabel('CH2 延遲（秒）').fill('0.2');
    await dialog.getByLabel('最小間隙（mm）').fill('1');
    await button('套用並模擬').click();
    await expect(page.locator('.dual-summary')).toContainText('同時進給',{timeout:30000});
    await expect(page.locator('.twin-readout')).toContainText('CH2');
    await expect(page.locator('.twin-track-seg')).toHaveCount(2);
    const frames=await page.evaluate(async()=>{
      const original=liveView.setState, slider=document.querySelector('[aria-label="模擬刀位"]');
      const play=document.querySelector('.twin-controls button.primary');
      const {plan,replay}=twinCache.get(partDraft), stock=replay.chuck_replay;
      const channels=plan.trace.map(()=>new Set());
      stock.events.forEach(([step],i)=>channels[step].add(stock.passes[stock.event_passes[i]].channel));
      const target=channels.findIndex((s,i)=>s.size===2 && plan.trace[i].kind==='cut' && plan.trace[i].peer.kind==='cut');
      if(target<1)throw Error('missing simultaneous removal');
      slider.value=target-1;
      slider.dispatchEvent(new Event('input'));
      const poses=[new Set(),new Set()];
      liveView.setState=state=>{
        if(state.peer){
          poses[0].add(JSON.stringify(state.toolPose));
          poses[1].add(JSON.stringify(state.peer.toolPose));
        }
        original.call(liveView,state);
      };
      try{
        play.click();
        const start=performance.now();
        while(poses.some(s=>s.size<3)&&performance.now()-start<6000)
          await new Promise(resolve=>requestAnimationFrame(resolve));
        play.click();
        return poses.map(s=>s.size);
      }finally{liveView.setState=original;}
    });
    expect(Math.min(...frames)).toBeGreaterThanOrEqual(3);
    await h.stage(page,'輸出');
    const post=button('匯出雙通道虛擬程式');
    await expect(post).toBeEnabled({timeout:30000});
    const nc=String(await h.download(page,()=>post.click()));
    const [header,...body]=nc.trim().split(/\r?\n/).map(s=>JSON.parse(s));
    expect(header.format).toBe('open-jcam-dual-v1');
    expect(header.virtual).toBe(true);
    expect(body.some(m=>m.peer?.kind==='entry')).toBe(true);
    await button('雙通道加工').click();
    await button('全部分開加工').click();
    await expect(page.locator('.twin-readout')).toBeVisible({timeout:30000});
    expect(await page.evaluate(()=>partDraft.dual_channels)).toBeUndefined();
    await expect(page.locator('.twin-readout')).not.toContainText('CH2');
  }
  expect(page.errors).toEqual([]);
  return 'Dual slide pairing, concurrent motion, checked virtual export and sequential reset passed.';
});
