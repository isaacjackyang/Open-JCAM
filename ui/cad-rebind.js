// Stage CAD replacements without letting unresolved picks become current references.
const sameCadPlacement = (a, b) => JSON.stringify(a?.exchange_placement) === JSON.stringify(b?.exchange_placement);
const meshCad = cad => !!cad?.faces?.length && cad.faces.every(face => face.surface === "STL");
function sameCadModel(a, b) {
  if (a === b) return true;
  if (!a || !b || a.kind !== b.kind || a.sha256 !== b.sha256 || a.deflection_mm !== b.deflection_mm || !sameCadPlacement(a,b)) return false;
  // STL hashes describe original bytes. Those bytes can have been opened in different units.
  return !meshCad(a) || JSON.stringify(modelBounds(a)) === JSON.stringify(modelBounds(b));
}
function cadStockStale(part) {
  const stock = part.milling_stock, cad = part.cad;
  return !!stock?.cad_sha256 && (stock.cad_sha256 !== cad?.sha256 || !sameCadPlacement(stock,cad));
}
function cadRebindPending(part) {
  return cadStockStale(part) || !!part.operations?.some?.(op => staleCad(op,part.cad) || staleCad(op?.machining_region,part.cad));
}
const cadPrimaryKeys = ["faces","edge","boundary_edges","island_edges","hole_edges"];
function primaryReferences(op) {
  return {faces:op.faces ?? [], edges:[...(op.edge ? [op.edge] : []), ...(op.boundary_edges ?? []),
    ...(op.island_edges ?? []).flat(), ...(op.hole_edges ?? [])]};
}
function previousCadBinding(record, cad) {
  return !!cad && record.source_sha256 === cad.sha256 && !staleCad(record,cad);
}

function meshSignature(record, face) {
  if (!face) return JSON.stringify([record.curve,record.points_mm,record.circle]);
  const keys = record.triangles_mm.map(triangle => {
    const points = triangle.map(point => point.join(","));
    return points.map((_,i) => [points[i],points[(i+1)%3],points[(i+2)%3]].join("|")).sort()[0];
  });
  return keys.sort().join(";");
}
function meshMatches(previous, current, ids, face) {
  if (!ids.length) return {};
  const byID = new Map(previous.map(entity => [entity.id,entity]));
  const candidates = new Map(), proposed = new Map(), count = new Map();
  for (const entity of current) {
    const signature = meshSignature(entity,face);
    const choices = candidates.get(signature) ?? [];
    choices.push(entity.id);
    candidates.set(signature,choices);
  }
  for (const id of ids) {
    const source = byID.get(id);
    const choices = source ? candidates.get(meshSignature(source,face)) ?? [] : [];
    if (choices.length === 1) {
      proposed.set(id,choices[0]);
      count.set(choices[0],(count.get(choices[0]) ?? 0)+1);
    }
  }
  return Object.fromEntries([...proposed].filter(([,id]) => count.get(id) === 1)
    .map(([from,id]) => [from,{status:"matched",id}]));
}
function cadEntityPayload(cad) {
  const {kind,sha256,exchange_asset_sha256,exchange_base64,exchange_placement} = cad;
  return {kind,sha256,exchange_asset_sha256,exchange_base64,exchange_placement};
}
async function compareCadPicks(previous, current, faces, edges) {
  if (!faces.length && !edges.length) return {faces:{},edges:{}};
  if (meshCad(previous) && meshCad(current)) return {
    faces:meshMatches(previous.faces,current.faces,faces,true),
    edges:meshMatches(previous.edges,current.edges,edges,false),
  };
  if (!meshCad(previous) && !meshCad(current) && previous.kind === current.kind &&
      previous.sha256 === current.sha256 && sameCadPlacement(previous,current)) {
    const unchanged = ids => Object.fromEntries(ids.map(id => [id,{status:"matched",id}]));
    return {faces:unchanged(faces),edges:unchanged(edges)};
  }
  if (!canPrepareNativeFace(previous) || !canPrepareNativeFace(current)) return {faces:{},edges:{},unavailable:true};
  const bridge = document.querySelector('meta[name="axiscam-step"]');
  try {
    const response = await streamFetch("/compare-cad",{method:"POST",headers:{"X-AxisCAM-Key":bridge.content,"Content-Type":"application/json"},
      body:JSON.stringify({previous:cadEntityPayload(previous),current:cadEntityPayload(current),faces,edges})}, "比對 CAD 版本");
    if (response.ok) return await response.json();
  } catch { /* Keep unresolved bindings available for explicit reselection. */ }
  return {faces:{},edges:{},unavailable:true};
}

function remapCadIds(ids, matches, validIds) {
  const mapped = ids.map(id => {
    const result = matches[id];
    return result?.status === "matched" && validIds.has(result.id) ? result.id : null;
  });
  return mapped.every(Boolean) ? mapped : null;
}
function remapSurfaceSeeds(previous, current, oldFaces, newFaces, seeds) {
  const triangles = (cad,ids) => ids.flatMap(id => cad.faces.find(face => face.id === id).triangles_mm);
  const key = (triangle,index) => [triangle[index],triangle[(index+1)%3]].map(point => point.join(",")).sort().join("|");
  const oldMesh = triangles(previous,oldFaces), newMesh = triangles(current,newFaces), boundary = new Map();
  for (const [i,triangle] of newMesh.entries()) for (let e=0; e<3; e++) {
    const edge = key(triangle,e);
    boundary.set(edge,boundary.has(edge) ? null : [i,e]);
  }
  const result = seeds.map(([i,e]) => oldMesh[i] && e>=0 && e<3 ? boundary.get(key(oldMesh[i],e)) : null);
  return result.every(Boolean) ? result : null;
}

async function rebindCadRevision(project, cad) {
  const previous = project.cad, part = structuredClone(project);
  part.cad = cad;
  const faces = new Set(), edges = new Set();
  for (const op of project.operations) {
    for(const d of op.drawing??[])for(const link of d.anchors??[])
      if(!link.stale)edges.add(link.edge);
    if (previousCadBinding(op,previous)) {
      const refs = primaryReferences(op);
      for (const id of refs.faces) faces.add(id);
      for (const id of refs.edges) edges.add(id);
    }
    const region = op.machining_region;
    if (region?.source !== "sketch" && region && previousCadBinding(region,previous))
      for (const id of region.ids ?? []) (region.source === "faces" ? faces : edges).add(id);
  }
  const matches = await compareCadPicks(previous,cad,[...faces],[...edges]);
  const faceIds = new Set(cad.faces.map(face => face.id)), edgeIds = new Set(cad.edges.map(edge => edge.id));
  const mapFaces = ids => remapCadIds(ids,matches.faces,faceIds);
  const mapEdges = ids => remapCadIds(ids,matches.edges,edgeIds);
  let rebound = 0, pending = 0;
  for (const [index,original] of project.operations.entries()) {
    const op = part.operations[index], refs = primaryReferences(original);
    if (refs.faces.length || refs.edges.length || original.source_sha256 || original.geometry_rebind_required) {
      const next = structuredClone(op);
      let complete = previousCadBinding(original,previous);
      for (const key of cadPrimaryKeys) if (complete && next[key] !== undefined) {
        if (key === "edge") {
          const id = mapEdges([next.edge]);
          if (id) next.edge = id[0]; else complete = false;
        } else if (key === "island_edges") {
          const loops = next.island_edges.map(mapEdges);
          if (loops.every(Boolean)) next.island_edges = loops; else complete = false;
        } else {
          const mapped = (key === "faces" ? mapFaces : mapEdges)(next[key]);
          if (mapped) next[key] = mapped; else complete = false;
        }
      }
      if (complete) {
        try {
          const key = next.job.method, mode = cadModes[key], ids = cadIds(next,mode);
          if (!mode || !ids.length) throw Error("missing machining geometry");
          const setup = part.setups.find(s => s.id === next.setup);
          if (key === "native_ball_uv") {
            if (previous.sha256 !== cad.sha256 || !sameCadPlacement(previous,cad) || ids[0] !== original.faces?.[0]) {
              const tool = part.tools.find(t => t.id === next.tool);
              await prepareNativeFace(cad,setup,ids,next.job,tool,part,next.voxel_rest === true);
            }
            delete next.source_deflection_mm;
          } else if (key === "surface_equidistant") {
            if(original.job.parameters.drive_facets)throw Error("mesh patch requires reselection");
            const seeds = remapSurfaceSeeds(previous,cad,original.faces,next.faces,original.job.parameters.seed_edges);
            if (!seeds) throw Error("mesh seed requires reselection");
            next.job.parameters.seed_edges = seeds;
          } else {
            prepareCadJob(cad,setup,key,next.job,ids,false);
            if(next.pilot_dia_mm)next.job.parameters.dia=next.pilot_dia_mm;
          }
          bindCad(next,mode,ids,cad);
        } catch { complete = false; }
      }
      if (complete) { part.operations[index] = next; rebound++; }
      else { op.geometry_rebind_required = true; pending++; }
    }
    const region = part.operations[index].machining_region;
    if (region && region.source !== "sketch") {
      const currentIds = previousCadBinding(region,previous) &&
        (region.source === "faces" ? mapFaces : mapEdges)(region.ids ?? []);
      if (currentIds?.length) {
        Object.assign(region,{ids:currentIds,source_sha256:cad.sha256,source_deflection_mm:cad.deflection_mm});
        delete region.geometry_rebind_required;
        rebound++;
      } else { region.geometry_rebind_required = true; pending++; }
    }
    if(original.drawing?.some(d=>d.anchors?.length)){
      // A project can also have been edited by a script. Never let stale
      // UI metadata overwrite a newer job or limiting polygon.
      syncSketchMetadata(part.operations[index],part.operations[index].drawing);
      const updated=sketchRebind(part.operations[index],cad,part.setups.find(s=>s.id===op.setup),mapEdges);
      part.operations[index]=updated.op;
      rebound+=updated.count;pending+=updated.pending;
    }
  }
  checkWorkpieceFile(part);
  return {part,rebound,pending,comparisonUnavailable:matches.unavailable};
}

function cadRebindSummary(update) {
  let status = uiText("模型已更新。沿用 {rebound} 組幾何，{pending} 組待重選。", update);
  if (update.comparisonUnavailable) status += " " + uiText("原始 CAD 比對未完成。");
  if (cadStockStale(update.part)) status += " " + uiText("三維剩料屬於舊版 CAD，請選擇原始毛坯或同版剩料。");
  return status;
}
