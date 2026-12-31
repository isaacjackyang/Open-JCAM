// Each MES snapshot lists dispatches, never executable program text. One
// batch can have a different controller alias for each setup. The caller
// checks the full job and matched NC digests against a verified local plan.
function factoryMesOrders(text){
  const invalid=()=>{throw Error(uiText("MES 派工格式無效，請核對機台、批號、工單及程式識別碼。"));};
  if(typeof text!=="string")invalid();
  if(text.length>factoryObservationLimit||new TextEncoder().encode(text).length>factoryObservationLimit)
    throw Error(uiText("單一實績檔案上限為 2 MB。"));
  let record;
  try{record=factoryObservationJSON(text.trim());}catch{invalid();}
  const fields=(v,allowed)=>{
    if(!v||typeof v!=="object"||Array.isArray(v)||Object.keys(v).some(k=>!allowed.includes(k)))invalid();
  };
  const identity=s=>{
    if(s==="UNAVAILABLE")invalid();
    try{return factoryObservationId(s);}catch{invalid();}
  };
  const digest=s=>typeof s==="string"&&/^[a-f0-9]{64}$/.test(s);
  const list=record?.orders===undefined?[record]:record.orders;
  if(record?.orders!==undefined)fields(record,["orders"]);
  if(!Array.isArray(list)||list.length>512)invalid();
  const batches=new Set();
  return list.map(order=>{
    fields(order,["machine","workOrder","id","job","programs","reason","finished","actual"]);
    const {id,job,programs,finished=false,actual={}}=order;
    const machine=identity(order.machine),workOrder=identity(order.workOrder??id);
    const reason=order.reason==null?null:factoryObservationId(order.reason);
    if(!digest(job)||!Array.isArray(programs)||!programs.length||programs.length>64)invalid();
    if(batches.has(identity(id)))throw Error(uiText("MES 重複派送同一批號，請核對派工清單。"));
    batches.add(id);
    const aliases=new Set();
    for(const entry of programs){
      fields(entry,["program","sha256"]);
      const name=identity(entry.program);
      if(!digest(entry.sha256))invalid();
      if(aliases.has(name))throw Error(uiText("MES 同批程式名稱重複，無法辨識裝夾。"));
      aliases.add(name);
    }
    // JSON.stringify would silently replace an overflowed number with null.
    const snapshot=JSON.stringify({id,job,finished,actual},(_,v)=>{
      if(typeof v==="number"&&!Number.isFinite(v))invalid();
      return v;
    });
    return {...factoryObservation(snapshot,job),machine,workOrder,programs,reason};
  });
}
function factoryMesMatch(orders,frame){
  // Preserve leading zeroes and case. A device UUID is an alternative exact
  // identity, never a reason to break a tie against another device name.
  const machines=orders.filter(o=>o.machine===frame.machine||o.machine===frame.uuid);
  if(!machines.length)throw Error(uiText("MES 沒有這台機台的派工。"));
  if(!frame.program||frame.program==="UNAVAILABLE")
    throw Error(uiText("CNC 尚未提供目前程式，暫停配對。"));
  const candidates=machines.flatMap(o=>o.programs.filter(p=>p.program===frame.program)
    .map(matched=>({...o,matched})));
  if(!candidates.length)throw Error(uiText("CNC 程式與 MES 派工不符。"));
  const matches=frame.job==null?candidates:candidates.filter(o=>o.workOrder===frame.job);
  if(!matches.length)throw Error(uiText("CNC 工單與 MES 派工不符。"));
  if(matches.length!==1)throw Error(uiText("同一程式對應多筆派工，請核對 CNC 工單號與 MES 批號。"));
  return matches[0];
}
function factoryMesExample({machine,id,job,programs,workOrder=id}){
  const order={machine,workOrder,...JSON.parse(factoryObservationExample(job,id)),reason:null,
    programs:programs.map(({program,sha256})=>({program,sha256}))};
  const text=JSON.stringify({orders:[order]},null,2)+"\n";
  factoryMesOrders(text);
  return text;
}
