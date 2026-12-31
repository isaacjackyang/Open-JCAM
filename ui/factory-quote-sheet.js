// Isolate the customer-facing document from the work order. Only the named
// fields below may appear in HTML, including metadata and print margins.
function factoryQuoteSheet(quote) {
  const {drawing,revision="",material,qty,unit,total,date,reference="",currency,scope=""}=quote??{};
  const text=v=>typeof v==="string"&&v.length<=256&&!/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/u.test(v);
  const isoDate=typeof date==="string"&&/^\d{4}-\d{2}-\d{2}$/.test(date)&&
    Number.isFinite(Date.parse(date))&&new Date(date).toISOString().slice(0,10)===date;
  // Verify the visible line and total in integer cents. This also tolerates
  // binary round-off in decimal amounts such as 0.1 * 3.
  const cents=v=>{
    if(!Number.isFinite(v)||v<=0)return null;
    const n=Math.round(v*100);
    return Number.isSafeInteger(n)&&n>0&&Math.abs(v*100-n)<1e-6?n:null;
  };
  const price=cents(unit),sum=cents(total);
  if(!text(drawing)||!drawing.trim()||!text(revision)||!text(material)||!material.trim()||!text(scope)||
      !text(reference)||!/^[a-f0-9]{0,64}$/i.test(reference)||!text(currency)||!/^[A-Z]{3}$/.test(currency)||
      !isoDate||!Number.isSafeInteger(qty)||qty<1||!price||!sum||price*qty!==sum)
    throw Error(uiText("請核對報價品項、日期、數量與未稅金額。"));

  const esc=v=>v.replace(/[&<>"']/g,c=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]));
  const t=key=>esc(uiText(key));
  const amount=n=>Math.floor(n/100).toLocaleString("en-US")+"."+String(n%100).padStart(2,"0");
  const pair=(label,value)=>'<div><dt>'+t(label)+'</dt><dd><bdi>'+esc(value)+'</bdi></dd></div>';
  const lang=typeof uiLanguage==="string"&&uiLanguage==="en"?"en":"zh-TW";
  const title=t("報價草稿");
  return `<!doctype html>
<html lang="${lang}"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'">
<title>${title}</title>
<style>
@page{size:A4 portrait;margin:18mm}
*{box-sizing:border-box}
body{margin:0;font:11pt/1.5 system-ui,"Microsoft JhengHei",sans-serif;font-variant-numeric:tabular-nums;color:#15313c;background:#eef3f4}
main{max-width:210mm;margin:5vw auto;background:white;padding:16mm 18mm;box-shadow:0 10px 40px #16383e16}
header{display:flex;align-items:flex-start;justify-content:space-between;gap:6mm;border-top:5px solid #126b60;padding:9mm 0}
h1{font-size:24pt;line-height:1.25;margin:0;font-weight:720}
dl,dd{margin:0}dd{font-weight:600;overflow-wrap:anywhere;white-space:pre-wrap}
dt,th{font-size:10pt;font-weight:500;color:#46636c}
header dl{text-align:right;max-width:52%}
header dl div+div{margin-top:2mm}
.item{padding:7mm 0;display:grid;grid-template-columns:2fr 1fr 2fr;gap:5mm;border-block:1px solid #b8cacb}
.item dd{margin-top:1.5mm;font-size:13pt}
table{width:100%;table-layout:fixed;border-collapse:collapse;text-align:right;margin:9mm 0}
th,td{padding:3mm;overflow-wrap:anywhere;vertical-align:baseline}
th{border-bottom:1px solid #c7d6d6;background:#edf5f4}
th:first-child,td:first-child{width:23%;text-align:left}
td{font-weight:600;font-size:13pt;border-bottom:2px solid #126b60;padding-block:6mm}
td:last-child{font-size:16pt;color:#07584f;font-weight:750}
footer{font-size:10pt;color:#5c4a29;line-height:1.6}
header,.item,table,footer{break-inside:avoid}
@media screen and (max-width:650px){
  main{margin:0;padding:6vw}header{flex-direction:column}header dl{text-align:left;max-width:100%}
  .item{grid-template-columns:1fr 1fr}.item div:first-child{grid-column:1/-1}
  td,td:last-child{font-size:11pt}th,td{padding:2mm 1mm}
}
@media print{body{background:white}main{margin:0;padding:0;box-shadow:none;max-width:none}}
</style></head>
<body><main>
<header><h1>${title}</h1><dl>${pair("日期",date)}${reference?pair("參考編號",reference):""}</dl></header>
<dl class="item">${pair("圖號",drawing)}${pair("版次",revision.trim()?revision:"—")}${pair("材料",material)}</dl>
<table><thead><tr><th scope="col">${t("交貨數量")}</th><th scope="col">${t("未稅單價")}</th><th scope="col">${t("未稅總額")}</th></tr></thead>
<tbody><tr><td>${qty.toLocaleString("en-US")}</td><td>${currency} ${amount(price)}</td><td>${currency} ${amount(sum)}</td></tr></tbody></table>
<footer>${scope?esc(scope)+"<br>":""}${t("此為估價草稿，尚未確認訂單。")}</footer>
</main></body></html>`;
}
