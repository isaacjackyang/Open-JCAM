'use strict';
const assert=require('node:assert/strict');
const fs=require('node:fs'),path=require('node:path'),vm=require('node:vm');
const test=require('node:test');
const source=fs.readFileSync(path.join(__dirname,'../ui/factory-quote-sheet.js'),'utf8');
const sample={drawing:'A-104',revision:'02',material:'6061-T6',qty:120,unit:123.45,total:14814,
  date:'2026-12-29',reference:'01ab2345cdef',currency:'TWD'};
function render(q,language='zh-TW'){
  const en={'報價草稿':'Draft quotation','未稅單價':'Unit price before tax','未稅總額':'Total before tax'};
  const scope=vm.createContext({uiLanguage:language,uiText:k=>language==='en'?en[k]??k:k});
  vm.runInContext(source,scope);
  return scope.factoryQuoteSheet(q);
}
test('Draft quote includes the accepted quantity and consistent pre-tax amounts in the current locale',()=>{
  const html=render(sample);
  for(const s of ['報價草稿','A-104','02','6061-T6','<td>120</td>','TWD 123.45','TWD 14,814.00',
    '2026-12-29','01ab2345cdef','未稅總額','尚未確認訂單','@page','@media print'])assert.ok(html.includes(s),s);
  const en=render({...sample,reference:'',revision:'',qty:3,unit:.1,total:.1*3,currency:'USD'},'en');
  assert.match(en,/<html lang="en">/);
  for(const s of ['Draft quotation','Unit price before tax','Total before tax','USD 0.30'])assert.ok(en.includes(s),s);
  assert.doesNotMatch(en,/01ab2345cdef|參考編號/);
});
test('Customer draft has no embedded order, private costs, external dependencies or active markup',()=>{
  const dirty={...sample,drawing:'</bdi><img src="x">',revision:"&'\"",material:'<script>alert(123)</script>'};
  const doc=render({...dirty,report:{unit_cost:'private-cost'},margin:.4637,customer:'secret',nc:'G90 G54 M6'});
  assert.equal(doc,render(dirty));
  assert.match(doc,/&lt;\/bdi&gt;&lt;img src=&quot;x&quot;&gt;/);
  assert.match(doc,/&amp;&#39;&quot;/);
  assert.match(doc,/&lt;script&gt;alert\(123\)&lt;\/script&gt;/);
  assert.doesNotMatch(doc,/<(?:script|img|iframe|object|link|form)\b|url\(|https?:|secret|private-cost|G90|0\.4637|毛利|成本/i);
});
test('Invalid dates, mismatched totals, malformed identifiers and nonpositive amounts fail closed',()=>{
  for(const change of [{drawing:' '},{material:null},{reference:'<bad>'},{currency:'USD"'},
    {revision:'abc\u202e123'},{date:'2025-02-29'},{date:'2026-13-01'},{date:'1/2/2026'},
    {qty:0},{qty:'120'},{qty:1.5},{unit:0},{unit:NaN},{unit:Infinity},{total:null},
    {unit:123.456,total:14814.72},{total:14814.01},{total:12345},{total:-1}]){
    assert.throws(()=>render({...sample,...change}),/核對報價/);
  }
  assert.throws(()=>render(null),/核對報價/);
});
