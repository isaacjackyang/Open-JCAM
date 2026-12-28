'use strict';
const {test}=require("node:test");
const assert=require("node:assert/strict");
const fs=require("node:fs");
const path=require("node:path");
const root=path.resolve(__dirname,"..");
const read=name=>fs.readFileSync(path.join(root,name),"utf8");
const code=["ui/production-core.js","ui/sheet-nesting.js"].map(read).join("\n");
const {shopNest,shopNestProject,shopNestSVG,shopNestDXF}=new Function('uiText','newMethod','projectPost',
  code+"\nreturn {shopNest,shopNestProject,shopNestSVG,shopNestDXF};")(s=>s,
  key=>JSON.parse(read("acceptance/inputs/methods/"+key+".job.json")),p=>p.operations[0].job.post);
const base={width:50,height:30,margin:2,kerf:2,spacing:1,rotate:false,common:true,rows:"A,20,20,2"};
test("adjacent compensated edges are cut once with no duplicated overlap",()=>{
  const job=shopNest(base);
  assert.equal(job.sheets.length,1);
  const sheet=job.sheets[0];
  assert.deepEqual(sheet.parts.map(p=>[p.x,p.y,p.width,p.height]),[[4,4,20,20],[26,4,20,20]]);
  assert.equal(sheet.sharedLength,22);
  assert.equal(sheet.cutLength,154);
  assert.equal(sheet.paths.length,5);
  assert.deepEqual(sheet.paths[0],[[25,3],[25,25]]);
  assert.equal(shopNestDXF(sheet).match(/\r\nLINE\r\n/g).length,5);
  assert.match(shopNestDXF(sheet),/\$ACADVER\r\n1\r\nAC1009\r\n9\r\n\$INSUNITS\r\n70\r\n4\r\n/);
  assert.match(shopNestSVG(job,sheet),/width="50mm" height="30mm"/);
});
test("independent passes allow for two kerfs plus web and split across sheets",()=>{
  const job=shopNest({...base,common:false});
  assert.equal(job.sheets.length,2);
  for(const sheet of job.sheets){
    assert.equal(sheet.sharedLength,0);
    assert.equal(sheet.paths.length,1);
    assert.deepEqual(sheet.paths[0][0],sheet.paths[0].at(-1));
  }
  const b=shopNest({...base,width:53,common:false});
  assert.equal(b.sheets.length,1);
  assert.equal(b.sheets[0].parts[1].x,29);
});
test("quarter-turn rotation fits tall parts, uncovered lines stay apart and partial common edges are split",()=>{
  const tall={...base,rows:"A,10,35,1"};
  assert.throws(()=>shopNest(tall));
  assert.equal(shopNest({...tall,rotate:true}).sheets[0].parts[0].rotation,90);
  const mixed=shopNest({...base,rows:"A,20,20,1\nB,20,10,1"}).sheets[0];
  assert.equal(mixed.sharedLength,12);
  assert.equal(mixed.cutLength,144);
});
test("many mixed rectangular blanks respect borders, separation, count and exact common-edge length",()=>{
  for(const common of [true,false]){
    const config={...base,width:158.27,height:91.12,margin:2.201,kerf:3.175,spacing:1.245,rotate:true,common,
      rows:"a,24,16,42\nb,14.2,22.15,65\nc,8.18,14.125,12\nd,48,11,10"};
    const job=shopNest(config);
    assert.equal(job.sheets.flatMap(s=>s.parts).length,129);
    for(const sheet of job.sheets){
      assert(sheet.usage>0&&sheet.usage<=100);
      let shared=0;
      for(const [i,p] of sheet.parts.entries()){
        const border=config.margin+config.kerf-1e-8;
        assert(p.x>=border&&p.y>=border&&p.x+p.width<=job.width-border&&p.y+p.height<=job.height-border);
        for(const q of sheet.parts.slice(0,i)){
          const gap=common?config.kerf:config.kerf*2+config.spacing;
          const dx=Math.max(q.x-p.x-p.width,p.x-q.x-q.width),dy=Math.max(q.y-p.y-p.height,p.y-q.y-q.height);
          assert(Math.max(dx,dy)>=gap-1e-8);
          if(common && Math.abs(dx-gap)<1e-8)shared+=Math.max(0,Math.min(p.y+p.height,q.y+q.height)-Math.max(p.y,q.y)+config.kerf);
          if(common && Math.abs(dy-gap)<1e-8)shared+=Math.max(0,Math.min(p.x+p.width,q.x+q.width)-Math.max(p.x,q.x)+config.kerf);
        }
      }
      assert(Math.abs(sheet.sharedLength-shared)<1e-6);
    }
  }
});
test("invalid orders, mismatched cutters and overdeep templates are refused",()=>{
  for(const p of [{rows:"A,20,22,257"},{kerf:0},{width:.00001},{margin:30},{rows:"A,3,4,1.1"}])assert.throws(()=>shopNest({...base,...p}));
  const part=JSON.parse(read("examples/sloped-plate.part.json"));
  const job=shopNest(base),cfg={toolId:"T2",depth:2,down:1,safe:4};
  const project=shopNestProject(part,job,0,cfg);
  assert.equal(project.operations.length,5);
  assert.equal(project.operations[0].job.method,"centerline");
  assert.equal(project.operations[0].job.parameters.dia,2);
  assert.equal(project.cad,undefined);
  assert(part.cad);
  assert.throws(()=>shopNestProject(part,job,0,{...cfg,toolId:"T1"}));
  assert.throws(()=>shopNestProject(part,job,0,{...cfg,depth:12}));
});
