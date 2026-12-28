// Real STEP → two independently posted files → one replayed material frame.
'use strict';
const h = require('./harness.cjs');
const {expect} = h;
h.run(async ({cleanup}) => {
  const browser = await h.launch();
  cleanup(() => browser.close());
  const page = await h.newPage(browser);
  // A local secure context supplies the workbench progress IDs.
  await page.route('http://127.0.0.1/factory-test', route => route.fulfill({contentType:'text/html',body:'<!doctype html>'}));
  await page.goto('http://127.0.0.1/factory-test');
  await page.context().setOffline(true);
  await page.setContent(h.fs.readFileSync(h.path.join(h.ROOT,'dist/Open-JCAM-Setup.html'),'utf8'));
  const cad = h.engine(['import-step','docs/demos/factory/two-side.step']);
  const result = await page.evaluate(async cad => {
    const {mesh,...inline} = cad;
    const scan = await nativeCall('factory-scan',inline);
    const groups = factoryGroups(scan);
    for (const g of groups) {
      const h = g.holes[0];
      g.rule = h.dia === 6
        ? {kind:'tap',nominal:6,pilot:5,pitch:1,threadDepth:12,hand:'right',entry:'either'}
        : {kind:'drill',entry:h.reverse?'either':g.side};
    }
    const {routes} = factoryRoutes(scan,groups);
    const dual = routes.find(r=>r.setups.length===2);
    const back = routes.find(r=>r.setups.length===1);
    const a = await factoryProgram(null,cad,dual.setups);
    const b = await factoryProgram(null,cad,back.setups);
    const errors = [];
    async function refused(fn) {
      try { await fn(); } catch(e) { errors.push(e.message); return; }
      throw Error('Incomplete, incompatible or stale planning data was accepted');
    }
    const missing = structuredClone(dual.setups);
    delete missing[0].groups.find(g=>g.rule.kind==='tap').rule.nominal;
    await refused(()=>factoryProgram(null,cad,missing));
    const p = structuredClone(a.project);
    p.tool_library_name='fixture';
    p.tools = p.tools.filter(t=>t.cutter_type!=='tap');
    await refused(()=>factoryProgram(p,cad,dual.setups));
    const unsupported = {...a.project,operations:[],project_post:'fanuc'};
    await refused(()=>factoryProgram(unsupported,cad,dual.setups));
    const stale = structuredClone(a);
    stale.programs[0].nc+='M30\n';
    await refused(()=>nativeCall('factory-program',stale));
    const blank = {kind:'box',width:100,height:64,thickness:12,allowance:1.5,grip:3};
    blank.support = factoryHolding(blank,scan,{jawWidth:125,jawHeight:40,opening:150,assumed:true}).support;
    const target = newMillPart('Box');
    target.cad=cad;
    target.setups=[];
    const prepared = factoryPrepareBlank(target,cad,blank);
    const route = factoryRoutes(scan,groups,blank).routes[0];
    const box = await factoryProgram(prepared.source,cad,route.setups);
    const crossing = structuredClone(route.setups);
    crossing[0].blank.support.width = 10;
    await refused(()=>factoryProgram(prepared.source,cad,crossing));
    return {box:box.programs, dual:a.programs, back:b.programs, errors, blockers:a.blockers, virtual:a.virtual_tools,
      final:a.revision, verified:a.verified, stock:a.stock.shape};
  },cad);
  const [front, rear] = result.dual;
  expect(result.verified).toBe(true);
  expect(front).toMatchObject({name:'OP10',wcs:54,verified:true});
  expect(rear).toMatchObject({name:'OP20',wcs:55,verified:true});
  expect(front.nc).toContain('G33.1');
  expect(rear.nc).toContain('G55');
  expect(rear.nc).not.toContain('G33.1');
  expect(front.ops.map(o=>o.slot)).toEqual([1,2,3,4,5]);
  expect(rear.ops.map(o=>o.slot)).toEqual([6,7]);
  expect(rear.stock.before_sha256).toBe(front.stock.after_sha256);
  expect(rear.stock.remaining_mm3).toBeLessThan(front.stock.remaining_mm3);
  expect(rear.depends_on).toBe(front.revision);
  expect(result.final).toBe(rear.revision);
  expect(result.back).toHaveLength(1);
  expect(result.back[0].id).toBe('B');
  expect(result.back[0].ops).toHaveLength(7);
  expect(result.virtual).toHaveLength(7);
  expect(result.errors).toHaveLength(5);
  expect(result.errors[4]).toContain('墊塊');
  const [first, second] = result.box;
  expect(first.stock.shape).toEqual([206,134,30]); // 103 × 67 × 15 mm at 0.5 mm
  expect(first.ops[0]).toMatchObject({method:'face',depth:1.5,stock_top_mm:1.5});
  expect(first.ops[1]).toMatchObject({method:'rect_profile',depth:9.5});
  expect(second.ops[1].depth).toBeCloseTo(2.7);
  expect(first.stock.after_sha256).toBe(second.stock.before_sha256);
  expect(first.ops[1].tool).toBe(second.ops[1].tool);
  expect(second.stock.remaining_mm3).toBeLessThan(100*64*12);
  expect(second.stock.remaining_mm3).toBeGreaterThan(71000);
  expect(result.blockers.join(' ')).toMatch(/平底/);
  expect(page.errors).toEqual([]);
  return 'Factory P0: shared magazine, independent readback, stock transfer and incompatible-program guards passed.';
});
