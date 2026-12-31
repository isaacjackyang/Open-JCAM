// Part coordinates match the STEP file. Only the slide translates. The
// visible spans of the five nested guards shorten toward a fixed rear edge.
function viseGroups(preset,opening,offset=[0,0,0]){
  if(!preset||!Number.isFinite(opening)||opening<0||opening>preset.mm.O)
    throw Error(uiText("請核對虎鉗型號與開口範圍。"));
  const {groups}=CAM_VISE_ASSETS[preset.id];
  const start=preset.opening_mm+preset.mm.J+preset.mm.L;
  const end=Math.max(...groups[2].points.map(p=>p[1]));
  const travel=opening-preset.opening_mm;
  return groups.map(({name,moving,bands,points})=>({name,bands,points:points.map(([x,y,z])=>{
    const shift=!moving?0:y<=start?travel:travel*(end-y)/(end-start);
    return [x+offset[0],y+shift+offset[1],z+offset[2]];
  })}));
}
function viseSceneObjects(preset,opening){
  return viseGroups(preset,opening).map(({name,bands,points})=>{
    const triangles=[];
    for(const {index} of bands)for(let i=0;i<index.length;i+=3)
      triangles.push([points[index[i]],points[index[i+1]],points[index[i+2]]]);
    return packSceneObject(preset.brand+" "+preset.model+" · "+opening+" mm · "+name,triangles,.2);
  });
}
function visePreview(id,bodies){
  if(!id)return null;
  const preset=CAM_VISES.find(p=>p.id===id);
  const replaces=["vise-base","jaw-low","jaw-high","vise-cover"];
  const [base,low,high,cover]=replaces.map(key=>bodies.find(b=>b.id===key));
  if(!preset||!base||!low||!high||!cover||cover.kind!=="base")return null;
  const origin=[(base.min_mm[0]+base.max_mm[0])/2,low.max_mm[1],base.min_mm[2]];
  const gap=high.min_mm[1]-origin[1];
  if(gap<0||gap>preset.mm.O+1e-6)return null;
  return {id,replaces,groups:viseGroups(preset,Math.min(gap,preset.mm.O),origin)};
}
async function downloadViseStep(preset){
  const bytes=Uint8Array.from(atob(CAM_VISE_ASSETS[preset.id].step),c=>c.charCodeAt(0));
  const stream=new Blob([bytes]).stream().pipeThrough(new DecompressionStream("gzip"));
  downloadText(preset.file,await new Response(stream).arrayBuffer(),"model/step");
}
