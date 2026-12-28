// F02 checks the CAD, automatic and production paths with real OCCT topology.
'use strict';
const h = require('./harness.cjs');
const {expect} = h;
h.run(async ({cleanup}) => {
  const browser = await h.launch();
  cleanup(() => browser.close());
  const page = await h.newPage(browser);
  await page.context().setOffline(true);
  await page.setContent(h.fs.readFileSync(h.path.join(h.ROOT,'dist/Open-JCAM-Setup.html'),'utf8'));
  const cad = h.engine(['import-step','docs/demos/factory/opposed-blind-holes.step']);
  async function inspect() {
    return page.evaluate(model => {
      const p = newMillPart('F02');
      p.cad = model;
      return [[0,0,10],[0,25,0]].map((origin,side) => {
        const setup = {...p.setups[0],model_origin_mm:origin,
          model_axes:side?[[1,0,0],[0,-1,0],[0,0,-1]]:[[1,0,0],[0,1,0],[0,0,1]]};
        const found = recognizeCadFeatures(model,setup);
        const list = featureProposals(found).filter(g => g.holes);
        const auto = autoFeatureProposals(p,setup).filter(g => g.holes);
        const stages = list.flatMap(g => shopHoleRecipe(g.holes[0],{kind:'drill',ratio:4}));
        return {holes:found.holes,skipped:found.unresolved.length,cad:list.map(g => g.drill),
          auto:auto.map(g => g.drill),shop:stages.map(s => s.parameters.depth)};
      });
    },cad);
  }
  const checks = await inspect();
  for (const [i,result] of checks.entries()) {
    expect(result.holes).toHaveLength(1);
    expect(result.holes[0]).toMatchObject({x:12,y:i?15:10,bottom:-3,web:4,through:false,dia:4});
    expect(result).toMatchObject({skipped:0,cad:[3],auto:[3],shop:[3]});
  }
  cad.faces.find(f => f.edges.length === 1).triangles_mm = [];
  for (const result of await inspect()) {
    expect(result).toEqual({holes:[],skipped:1,cad:[],auto:[],shop:[]});
  }
  expect(page.errors).toEqual([]);
  return 'Opposed flat blind holes remain separate in CAD, automatic planning and production.';
});
