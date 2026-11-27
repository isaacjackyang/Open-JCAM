// Boundary picking uses the mesh's original facet and local edge numbers.
function patchEdges(mesh) {
  const records = new Map();
  for (const [face, triangle] of mesh.entries()) {
    if (!Array.isArray(triangle) || triangle.length !== 3 ||
        triangle.some(p => !Array.isArray(p) || p.length !== 3 || p.some(x => !Number.isFinite(x)))) throw Error('請檢查曲面頂點 XYZ。');
    for (let side = 0; side < 3; side++) {
      const a = triangle[side], b = triangle[(side+1)%3];
      const key = [JSON.stringify(a),JSON.stringify(b)].sort().join('/');
      if (records.has(key)) records.get(key).count++;
      else records.set(key,{a,b,face,side,count:1});
    }
  }
  return [...records.values()];
}
function surfaceBoundaryPanel(host, job, changeSeed) {
  const panel=el('section'),bar=el('div',undefined,'row'), importFile=el('input'), units=el('select'), picker=el('select');
  importFile.type='file';importFile.accept='.stl';importFile.setAttribute('aria-label','沿面加工 STL');
  units.setAttribute('aria-label','沿面模型長度單位');choices(units,{mm:'毫米',inch:'英吋'},'mm');
  picker.setAttribute('aria-label','加工起始邊');
  bar.append(units,importFile,picker);panel.append(el('h2','曲面與起始邊'),bar);
  const canvas=el('canvas',undefined,'axis-canvas');canvas.width=840;canvas.height=300;canvas.style.aspectRatio='840/300';canvas.style.cursor='crosshair';
  canvas.setAttribute('aria-label','點選曲面邊界的 XY 俯視圖');panel.append(canvas,el('p','點選外框或孔邊可增減起始邊。橘線為起始邊，綠線為工件上的名義接觸線。'));host.append(panel);
  let boundary=[],edges=[],oldMesh=null,projectXY;
  function draw(passes=[]){
    const mesh=job.parameters.surface_mesh,g=canvas.getContext('2d');
    g.clearRect(0,0,840,300);
    if(oldMesh!==mesh){
      boundary=[];edges=[];picker.replaceChildren();oldMesh=mesh;
      try{edges=patchEdges(mesh);boundary=edges.filter(e=>e.count===1);}catch{return;}
      for(const e of boundary){const option=el('option','面 '+e.face+' · 邊 '+e.side);option.value=e.face+'/'+e.side;picker.append(option);}
    }
    if(!edges.length)return;
    const selected=new Set((Array.isArray(job.parameters.seed_edges)?job.parameters.seed_edges:[]).map(q=>Array.isArray(q)?q.join('/'):''));
    picker.value=selected.size===1?[...selected][0]:'';
    let x=Infinity,y=Infinity,X=-Infinity,Y=-Infinity;
    for(const {a,b} of edges)for(const q of [a,b]){x=Math.min(x,q[0]);X=Math.max(X,q[0]);y=Math.min(y,q[1]);Y=Math.max(Y,q[1]);}
    const scale=Math.min(788/Math.max(.001,X-x),250/Math.max(.001,Y-y));
    projectXY=q=>[420+(q[0]-(x+X)/2)*scale,150-(q[1]-(y+Y)/2)*scale];
    function line(points){g.moveTo(...projectXY(points[0]));for(let i=1;i<points.length;i++)g.lineTo(...projectXY(points[i]));}
    g.lineWidth=1;g.strokeStyle='#465958';g.beginPath();for(const e of edges)line([e.a,e.b]);g.stroke();
    g.strokeStyle='#afc2ba';g.lineWidth=2;g.beginPath();for(const e of boundary)line([e.a,e.b]);g.stroke();
    g.strokeStyle='#83dcac';g.lineWidth=1.8;g.beginPath();for(const pass of passes)line(pass.contact_mm);g.stroke();
    g.strokeStyle='#ffc06e';g.lineWidth=4;g.beginPath();for(const e of boundary)if(selected.has(e.face+'/'+e.side))line([e.a,e.b]);g.stroke();
  }
  picker.onchange=()=>changeSeed([picker.value.split('/').map(Number)]);
  canvas.onclick=event=>{
    if(!projectXY)return;
    const box=canvas.getBoundingClientRect(),x=(event.clientX-box.left)*840/box.width,y=(event.clientY-box.top)*300/box.height;
    let closest=null,min=12;
    for(const e of boundary){const a=projectXY(e.a),b=projectXY(e.b),dx=b[0]-a[0],dy=b[1]-a[1],t=Math.min(1,Math.max(0,((x-a[0])*dx+(y-a[1])*dy)/(dx*dx+dy*dy)));
      const gap=Math.hypot(x-a[0]-t*dx,y-a[1]-t*dy);if(gap<min){closest=e;min=gap;}}
    if(!closest)return;
    const q=[closest.face,closest.side],old=Array.isArray(job.parameters.seed_edges)?job.parameters.seed_edges:[],remaining=old.filter(v=>String(v)!==String(q));
    changeSeed(remaining.length===old.length?[...old,q]:remaining);
  };
  importFile.onchange=async()=>{
    const file=importFile.files[0];if(!file)return;
    try{
      const mesh=readStl(await file.arrayBuffer(),units.value);
      const first=patchEdges(mesh).find(e=>e.count===1);if(!first)throw Error('請匯入具有邊界的開放加工曲面。');
      const draft=structuredClone(job);
      Object.assign(draft.parameters,{surface_mesh:mesh,seed_edges:[[first.face,first.side]],subdivisions:Math.min(job.parameters.subdivisions,Math.max(1,Math.floor(Math.sqrt(60000/mesh.length))))});
      if(host.contains(panel)){openMethod(job.method,draft);note('已載入 '+file.name+'，可點選加工起始邊。');}
    }catch(e){note(e.message,true);}finally{importFile.value='';}
  };
  draw();return draw;
}
