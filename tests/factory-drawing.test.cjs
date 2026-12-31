'use strict';
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const test=require('node:test');
const vm=require('node:vm');
const zlib=require('node:zlib');

const root=path.resolve(__dirname,'..');
const c=vm.createContext({TextDecoder,Uint8Array});
for(const file of ['factory-drawing-read','factory-drawing-model','factory-drawing']){
  vm.runInContext(fs.readFileSync(path.join(root,'ui',file+'.js'),'utf8'),c,{filename:file+'.js'});
}
const cad=JSON.parse(fs.readFileSync(path.join(root,'docs/demos/factory/two-side.cad.json'),'utf8'));
function part(){
  // Dimensions and physical-hole IDs from factory-scan of the two-side fixture.
  function hole(x,y,dia,through=true){
    const h={id:(through?'T':'B')+'@'+x+','+y,x,y,kind:'hole',dia,through,top:0,bottom:through?-12:-5};
    if(through)h.reverse={...h,y:64-y};
    return h;
  }
  return {cad,meta:{drawing:'JC-008',revision:'A',material:'6061-T6'},
    scan:{unresolved:[],setups:[
      {id:'A',holes:[hole(12,12,8),hole(88,12,8),hole(12,52,8),hole(88,52,8),hole(35,42,6),hole(65,42,6)]},
      {id:'B',holes:[hole(30,45,10,false),hole(70,45,10,false)]}
    ]},blank:{width:103,height:67,thickness:15},report:{release:{blocked:true}}};
}
const compare=(doc,state=part(),unit='auto')=>structuredClone(c.factoryDrawingCompare(c.factoryDrawingParse(doc,unit),state));
const result=(s,state,unit)=>compare(c.factoryDrawingText(s),state,unit);
const states=report=>report.rows.map(r=>r.status);
function file(name,buf){
  const data=Buffer.from(buf);
  return {name,size:data.length,arrayBuffer:async()=>data.buffer.slice(data.byteOffset,data.byteOffset+data.length)};
}

// Build a real PDF with page tree, Type1 font, deflated content streams,
// literal strings, a TJ array split across runs and a page without text.
function pdfFixture(){
  const stream=s=>{
    const bytes=zlib.deflateSync(Buffer.from(s,'latin1'));
    return '<< /Length '+bytes.length+' /Filter /FlateDecode >>\nstream\n'+bytes.toString('latin1')+'\nendstream';
  };
  const page=ref=>'<< /Type /Page /Parent 2 0 R /MediaBox [0 0 600 800] /Resources << /Font << /F1 3 0 R >> >> /Contents '+ref+' 0 R >>';
  const objects=[
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Count 2 /Kids [4 0 R 6 0 R] >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>',
    page(5),
    stream('BT /F1 12 Tf 40 750 Td 20 TL (UNITS mm) Tj T* [(X = 1) 0 (00)] TJ T* (Y = 65) Tj T* (4X \\3308 \\2610.05 THRU) Tj T* (Ra 1.6) Tj ET'),
    page(7),stream('0.5 g 20 20 100 100 re f')
  ];
  let out='%PDF-1.5\n%\xff\xff\xff\xff\n';
  const offsets=[];
  objects.forEach((body,i)=>{
    offsets.push(out.length);
    out+=(i+1)+' 0 obj\n'+body+'\nendobj\n';
  });
  const xref=out.length;
  out+='xref\n0 '+(objects.length+1)+'\n0000000000 65535 f \n';
  for(const n of offsets)out+=String(n).padStart(10,'0')+' 00000 n \n';
  out+='trailer\n<< /Size '+(objects.length+1)+' /Root 1 0 R >>\nstartxref\n'+xref+'\n%%EOF\n';
  return Buffer.from(out,'latin1');
}
test('PDF.js reads compressed annotation runs offline and flags a non-text page for manual review',async()=>{
  const pdf=await import('pdfjs-dist/legacy/build/pdf.mjs');
  c.factoryDrawingPdf={getDocument(opts){
    for(const name of ['isEvalSupported','useWasm','useSystemFonts','useWorkerFetch'])assert.equal(opts[name],false);
    for(const name of ['url','cMapUrl','standardFontDataUrl','wasmUrl'])assert.equal(opts[name],undefined);
    return pdf.getDocument(opts);
  }};
  const doc=await c.factoryDrawingRead(file('test.PDF',pdfFixture()));
  assert.equal(doc.pages,2);
  assert.deepEqual(Array.from(doc.empty),[2]);
  assert.equal(doc.lines.every(l=>l.page===1),true);
  const report=compare(doc);
  assert.deepEqual(states(report),['candidate','mismatch','candidate','unknown']);
  assert.equal(report.rows[2].count,4);
  assert.equal(report.rows[2].entry.min,7.95);
  assert.equal(report.rows[3].entry.kind,'roughness');
});

function dxf(entities,unit=4){
  return [0,'SECTION',2,'HEADER',9,'$INSUNITS',70,unit,0,'ENDSEC',
    0,'SECTION',2,'ENTITIES',...entities,0,'ENDSEC',0,'EOF'].join('\r\n');
}
test('DXF respects model space, units, DIMENSION overrides, MTEXT formatting and circle ambiguity',async()=>{
  const text=dxf([
    0,'DIMENSION',70,32,42,100,1,'X = <> %%p0.2',
    0,'DIMENSION',70,35,42,8,1,'4X %%c<> THRU',
    0,'DIMENSION',70,0,42,64,1,'Y = 65',
    0,'DIMENSION',70,1,13,0,23,0,14,3,24,4,
    0,'MTEXT',3,'{\\H1.0x;Z = 12 ',1,'\\S+0.1^-0.2;\\PRa 1.6}',
    0,'TEXT',67,1,1,'Y=999',0,'CIRCLE',40,4,0,'CIRCLE',40,4
  ]);
  const doc=await c.factoryDrawingRead(file('part.dxf',text));
  const report=compare(doc);
  assert.deepEqual(states(report),['candidate','candidate','unknown','unknown','candidate','unknown','unknown']);
  assert.equal(report.rows[2].reason,'override');
  assert.equal(report.rows[3].entry.value,5);
  assert.equal(report.rows[4].entry.min,11.8);
  assert.equal(report.rows[5].entry.kind,'roughness');
  assert.equal(report.rows[6].entry.kind,'circle');
  assert.equal(doc.omitted,1);
});

test('labels compare to the current CAD envelope and metadata, never blank allowances or release state',()=>{
  const s=part(),before=structuredClone(s);
  const report=result('UNITS mm\nDWG JC-008\nREV B\n材料 6061-T6\nX=100 ±0.05\nY=65\nZ=12.2 +0.1/-0.2',s);
  assert.deepEqual(states(report),['candidate','mismatch','candidate','candidate','mismatch','candidate']);
  assert.equal(report.rows[4].actual,64);
  assert.deepEqual(report.size,[100,64,12]);
  assert.deepEqual(s,before);
  const other={...s,cad:{bounds_mm:[[3,5,7],[103,70,19]]}};
  assert.deepEqual(states(result('SIZE 100×65×12 mm',other)),['candidate','candidate','candidate']);
  assert.equal(result('X=100mm',{}).unknown,1);
});

test('unknown and mixed units, axes, fit classes, threads, finish and tolerance notes stay unverified',()=>{
  assert.equal(result('X=100').unknown,1);
  assert.equal(result('X=100',part(),'mm').candidate,1);
  assert.equal(result('X=100mm\nZ=0.5 inch').unknown,2);
  assert.equal(result('X=100mm\nZ=0.5inch',part(),'mm').unknown,2);
  assert.equal(result('X=3.937 ±0.001″').candidate,1);
  assert.equal(result('2X Ø6 THRU BLIND',part(),'mm').unknown,1);
  assert.equal(result('X=3.937 ±0.001 inch').candidate,1);
  const notes=result('UNITS mm\n100 ±0.05\nØ8 H7\nM6×1-6H\nRa 3.2\nRz 6.3\n位置度 0.05\nR2\nY=64 ±');
  assert.equal(notes.unknown,8);
  assert.equal(notes.candidate,0);
  assert.equal(result('Y=64 +0.1/-0.1\nZ=12.5±.5',part(),'mm').candidate,2);
});

test('physical IDs exclude reverse entries, uncertain recognitions and missing or ambiguous subsets',()=>{
  const s=part();
  s.scan.setups[1].holes.push(s.scan.setups[0].holes[0].reverse);
  const rows='UNITS mm\n4× Ø8 THRU\n2-φ10 深5\n2X Ø10 DEPTH 4\nØ8\n3X Ø6 通孔';
  const report=result(rows,s);
  assert.deepEqual(states(report),['candidate','candidate','mismatch','unknown','mismatch']);
  assert.equal(report.holes,8);
  s.scan.unresolved.push({reason:'unclassified face'});
  assert.equal(result(rows,s).unknown,5);
  s.scan.unresolved=[];
  s.scan.setups[0].holes[0].kind='counterbore';
  assert.equal(result('4X Ø8 THRU',s,'mm').unknown,1);
});

test('unsupported, malformed or oversized input cannot silently turn into measurements',async()=>{
  await assert.rejects(c.factoryDrawingRead(file('notes.pdf','text')),/PDF/);
  await assert.rejects(c.factoryDrawingRead(file('nc.nc','A')),/12 MB/);
  await assert.rejects(c.factoryDrawingRead({name:'part.dxf',size:13*1024*1024}),/12 MB/);
  assert.throws(()=>c.factoryDrawingDXF('0\nSECTION\n2\nENTITIES\n0\nEOF'));
  assert.throws(()=>c.factoryDrawingDXF('ACAD Binary DXF\0'));
  assert.throws(()=>c.factoryDrawingText('a'.repeat(2049)));
  assert.throws(()=>result('X=100mm\n'.repeat(601)));
  const pasted=await c.factoryDrawingRead(file('notes.txt','UNITS mm\nX=100\nRa 1.6'));
  assert.deepEqual(states(compare(pasted)),['candidate','unknown']);
});
