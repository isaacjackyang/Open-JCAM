// One MTConnect /current snapshot, never a series inferred from /sample.
// Observation timestamps may be old for items whose value hasn't changed.
// Use the Agent's creationTime for the snapshot, not the last tool change.
function factoryCncFrame(text,options={}){
  const invalid=()=>{throw Error(uiText("MTConnect 快照的時間、序號或觀測值無效。"));};
  const conflict=()=>{throw Error(uiText("MTConnect 觀測重複或不明確，請核對資料來源。"));};
  if(typeof text!=="string")invalid();
  const limit=2*1024*1024;
  if(text.length>limit||new TextEncoder().encode(text).length>limit)throw Error(uiText("單一實績檔案上限為 2 MB。"));
  if(/<!DOCTYPE|<!ENTITY/i.test(text))throw Error(uiText("MTConnect XML 不接受文件型別宣告。"));
  const doc=new DOMParser().parseFromString(text,"application/xml"),root=doc.documentElement,ns=root.namespaceURI;
  if(root.localName!=="MTConnectStreams"||!/^urn:mtconnect\.org:MTConnectStreams:\d+\.\d+$/.test(ns??"")||
      doc.getElementsByTagNameNS("*","parsererror").length)throw Error(uiText("請選擇有效的 MTConnectStreams XML。"));
  const children=(e,tag)=>[...e.children].filter(n=>n.namespaceURI===ns&&n.localName===tag);
  function single(e,tag){
    const matches=children(e,tag);
    if(matches.length!==1)invalid();
    return matches[0];
  }
  function clean(s,max=128){
    const v=s?.trim()??"";
    if(v.length>max||/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/u.test(v))invalid();
    return v;
  }
  const attr=(e,key)=>clean(e.getAttribute(key));
  function timestamp(s){
    const m=/^(\d{4}-\d\d-\d\d)T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,9})?(Z|[+-](?:(?:0\d|1[0-3]):[0-5]\d|14:00))$/.exec(s);
    if(!m||m[2]==="-00:00"||!Number.isFinite(Date.parse(s))||
        new Date(m[1]+"T00:00:00Z").toISOString().slice(0,10)!==m[1])invalid();
    return new Date(s).toISOString();
  }
  function integer(s){
    if(!/^\d+$/.test(s)||!Number.isSafeInteger(Number(s)))invalid();
    return Number(s);
  }
  const header=single(root,"Header"),instance=attr(header,"instanceId");
  const seq=integer(attr(header,"nextSequence")),at=timestamp(attr(header,"creationTime"));
  if(!/^\d{1,20}$/.test(instance)||seq===0)invalid();
  if(header.hasAttribute("lastSequence")&&integer(attr(header,"lastSequence"))>=seq)invalid();
  // An Agent may describe itself alongside the machine. It is not a CNC.
  const devices=children(single(root,"Streams"),"DeviceStream")
    .filter(d=>!children(d,"ComponentStream").some(c=>attr(c,"component")==="Agent"));
  const wanted=clean(options.device),requestedPath=clean(options.path);
  const matches=devices.filter(d=>!wanted||[attr(d,"name"),attr(d,"uuid")].includes(wanted));
  if(matches.length!==1)throw Error(uiText("請指定唯一的 MTConnect 機台名稱或 UUID。"));
  const device=matches[0],uuid=attr(device,"uuid"),machine=attr(device,"name")||uuid;
  if(!machine||uuid&&devices.some(d=>d!==device&&attr(d,"uuid")===uuid))invalid();
  const streams=children(device,"ComponentStream");
  const paths=streams.filter(c=>attr(c,"component")==="Path");
  const matching=paths.filter(c=>!requestedPath||attr(c,"componentId")===requestedPath);
  if((paths.length||requestedPath)&&(matching.length!==1||!attr(matching[0],"componentId")))
    throw Error(uiText("請指定唯一的 MTConnect 加工通道 componentId。"));
  const path=matching.length?attr(matching[0],"componentId"):"";
  const items=new Set(),sequences=new Set(),values=new Map(),alarms=new Set();
  function observation(n,condition=false){
    const id=attr(n,"dataItemId"),num=integer(attr(n,"sequence"));
    if(!id||num===0||num>=seq||n.childElementCount)invalid();
    timestamp(attr(n,"timestamp"));
    if(sequences.has(num)||!condition&&items.has(id))conflict();
    sequences.add(num);
    if(!condition)items.add(id);
    const value=clean(n.textContent,condition?512:128);
    return !value||value==="UNAVAILABLE"?null:value;
  }
  function put(key,n){
    if(values.has(key))conflict();
    values.set(key,observation(n));
  }
  for(const c of streams){
    if(paths.includes(c)&&c!==matching[0])continue;
    // With multiple channels the device-wide counter, tool and program
    // cannot be attributed to a particular channel.
    const local=paths.length<=1||c===matching[0];
    for(const events of children(c,"Events"))for(const n of events.children){
      const type=n.localName,sub=attr(n,"subType");
      // Optional adapter extensions, never inferred from a part number.
      if(["WorkOrder","WorkOrderId","JobId","JobOrderId"].includes(type)){
        if(local)put("job",n);
      }else if(["StopReason","DowntimeReason"].includes(type))put("reason",n);
      else if(n.namespaceURI===ns){
        if(["Availability","ControllerMode","EmergencyStop"].includes(type))put(type,n);
        else if(local){
          if(["Execution","ToolNumber","ToolId"].includes(type))put(type,n);
          if(type==="Program"&&["","MAIN","ACTIVE"].includes(sub))put(type+sub,n);
          if(type==="PartCount"&&["","ALL","COMPLETE","GOOD"].includes(sub))put(type+sub,n);
        }
      }
    }
    // A condition can have simultaneous faults with different native codes.
    // Warnings and normal observations do not establish a stop.
    for(const group of children(c,"Condition"))for(const fault of children(group,"Fault")){
      const message=observation(fault,true);
      const alarm=[attr(fault,"nativeCode"),message].filter(Boolean).join(" ")||attr(fault,"type");
      if(alarm)alarms.add(alarm);
    }
  }
  // Explicitly unavailable primary data must not fall back to a subprogram,
  // a different counter or a second tool identity.
  const get=(...keys)=>values.get(keys.find(k=>values.has(k)))??null;
  const count=(...keys)=>get(...keys)==null?null:integer(get(...keys));
  const availability=get("Availability");
  if(availability!==null&&availability!=="AVAILABLE")invalid();
  const available=values.has("Availability")?availability==="AVAILABLE":null;
  if(get("EmergencyStop")==="TRIGGERED")alarms.add("EMERGENCY_STOP");
  const qty=count("PartCountCOMPLETE","PartCountALL","PartCount"),good=count("PartCountGOOD");
  if(qty!==null&&good!==null&&good>qty)invalid();
  return {machine,uuid,path,instance,seq,at,available,execution:get("Execution")?.toUpperCase()??"UNAVAILABLE",
    program:get("ProgramMAIN","Program","ProgramACTIVE")??"",job:get("job"),tool:get("ToolNumber","ToolId"),
    qty,good,reason:get("reason"),alarm:[...alarms].sort().join(" / ").slice(0,512)||null,mode:get("ControllerMode")};
}
