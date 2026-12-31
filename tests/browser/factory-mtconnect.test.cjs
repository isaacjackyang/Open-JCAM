'use strict';
const h=require('./harness.cjs');
const {expect}=h;
h.run(async({cleanup})=>{
  const server=await h.staticServer();cleanup(server.close);
  const browser=await h.launch();cleanup(()=>browser.close());
  const page=await h.newPage(browser);
  await page.goto(server.url+'/Open-JCAM-Setup.html');
  const source=h.fs.readFileSync(h.path.join(h.ROOT,'docs/demos/factory/cnc-current.xml'),'utf8');
  const frame=(text,options)=>page.evaluate(([text,options])=>factoryCncFrame(text,options),[text,options]);
  async function rejected(text,options){
    let caught=false;
    try{await frame(text,options);}catch(e){caught=true;}
    h.assert(caught,'Unsafe, ambiguous or malformed CNC snapshot accepted');
  }
  const expected={machine:'VMC-01',uuid:'mill-01',path:'path1',instance:'34',seq:113,
    at:'2026-12-29T08:00:00.000Z',available:true,execution:'ACTIVE',program:'O1001',
    job:'WO-2401',tool:'T1',qty:100,good:98,mode:'AUTOMATIC',reason:null,alarm:null};
  expect(await frame(source)).toEqual(expected);
  expect(await frame(source.replace('T08:00:00Z','T16:00:00+08:00'))).toEqual(expected);
  const observation=(tag,seq,id,value,attrs='')=>
    '<'+tag+' dataItemId="'+id+'" sequence="'+seq+'" timestamp="2026-12-29T07:59:00Z" '+attrs+'>'+value+'</'+tag+'>';
  const add=events=>source.replace('<Execution ',events+'<Execution ');
  const extra=observation('Program',70,'active','O0009','subType="ACTIVE"')+
      observation('Program',71,'scheduled','O0055','subType="SCHEDULE"')+
      observation('PartCount',72,'remaining','25','subType="REMAINING"')+
      observation('PartCount',73,'target','125','subType="TARGET"')+
      observation('PartCount',74,'bad','2','subType="BAD"')+
      observation('ToolId',75,'asset','Z154');
  expect(await frame(add(extra))).toEqual(expected);
  expect(await frame(add(extra).replace('>O1001<','>UNAVAILABLE<').replace('>T1<','>UNAVAILABLE<')))
    .toEqual({...expected,program:'',tool:null});
  expect(await frame(source.replaceAll('ToolNumber','ToolId').replace(' subType="MAIN"','').replace(' subType="ALL"',''))).toEqual(expected);
  expect(await frame(add(observation('PartCount',75,'finished','99','subType="COMPLETE"'))))
    .toEqual({...expected,qty:99});
  const stopped=add(observation('shop:DowntimeReason',70,'stop','Coolant low'))
    .replace('>ACTIVE<','>FEED_HOLD<').replace('</Condition>',
      observation('Fault',71,'alarm','Level','type="SYSTEM" nativeCode="A01"')+
      observation('Fault',72,'alarm','Door','type="SYSTEM" nativeCode="A02"')+
      observation('Warning',73,'heat','Check','type="TEMPERATURE"')+'</Condition>');
  expect(await frame(stopped)).toEqual({...expected,execution:'FEED_HOLD',reason:'Coolant low',alarm:'A01 Level / A02 Door'});
  const unavailable=source.replace('>AVAILABLE<','>UNAVAILABLE<').replace('>ACTIVE<','>UNAVAILABLE<')
    .replace('>100<','>UNAVAILABLE<').replace('>98<','>UNAVAILABLE<').replace('>WO-2401<','>UNAVAILABLE<');
  expect(await frame(unavailable)).toEqual({...expected,available:false,execution:'UNAVAILABLE',job:null,qty:null,good:null});
  const sparse=source.replace(/<Availability .*?<\/Availability>/,'').replace(/<Execution .*?<\/Execution>/,'')
    .replace('subType="ALL"','subType="TARGET"').replaceAll('shop:WorkOrder','PartId');
  expect(await frame(sparse)).toEqual({...expected,available:null,execution:'UNAVAILABLE',qty:null,job:null});
  const second='<DeviceStream name="VMC-02" uuid="mill-02"><ComponentStream component="Controller" componentId="ctrl2">'+
      '<Events>'+observation('Execution',77,'other','READY')+'</Events></ComponentStream></DeviceStream>';
  const both=source.replace('</Streams>',second+'</Streams>');
  await rejected(both);
  expect(await frame(both,{device:'mill-01'})).toEqual(expected);
  expect((await frame(both,{device:'VMC-02'})).execution).toBe('READY');
  expect(await frame(both.replace('component="Controller" componentId="ctrl2"','component="Agent" componentId="ctrl2"'))).toEqual(expected);
  await rejected(both.replace('mill-02','mill-01'),{device:'VMC-01'});
  await rejected(source,{device:'unknown'});
  const path='<ComponentStream component="Path" componentId="path2"><Events>'+
    observation('Program',80,'main2','O9911')+'</Events></ComponentStream>';
  const multi=source.replace('</DeviceStream>',path+'</DeviceStream>');
  await rejected(multi);
  await rejected(multi,{path:'other'});
  await rejected(multi.replace('path2','path1'),{path:'path1'});
  expect(await frame(multi,{device:'VMC-01',path:'path1'})).toEqual(expected);
  expect(await frame(multi.replace('</ControllerMode>','</ControllerMode>'+observation('PartCount',64,'shared','98')),
    {path:'path2'})).toEqual({...expected,path:'path2',execution:'UNAVAILABLE',program:'O9911',job:null,tool:null,qty:null,good:null});
  for(const malformed of [
    '<!DOCTYPE a><a/>','<MTConnectStreams/>',source.slice(0,-8),source.replace('urn:mtconnect.org','urn:unrelated'),
    source.replace('nextSequence="113"','nextSequence="9007199254740992"'),
    source.replace('sequence="112"','sequence="114"'),source.replace('instanceId="34"','instanceId="agent"'),
    source.replace('08:00:00Z','08:00:00'),source.replace('12-29T08','02-29T08'),
    source.replace('>100<','>99.5<'),source.replace('>98<','>101<'),source.replace('>98<','>-2<'),
    source.replace('>O1001<','>O<node/>1001<'),source.replace('>O1001<','>O&#x202e;1001<'),
    add(observation('Program',74,'dup','O9999','subType="MAIN"')),
    add(observation('Execution',77,'exec2','STOPPED')),
    add(observation('ToolId',78,'wo','tool')),add(observation('ToolId',45,'tool2','tool'))
  ])await rejected(malformed);
  expect(page.errors).toEqual([]);
});
