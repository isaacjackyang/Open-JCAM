// Convert planar DXF centerlines into the same work-coordinate polylines accepted by both engines.
function dxfPaths(source, unitOverride, depth) {
  if (source.length > 8_000_000) throw Error("DXF 檔案超過 8 MB。");
  if (!Number.isFinite(depth) || depth <= 0) throw Error("請輸入正數切深。");
  const lines = source
    .replace(/^\uFEFF/, "")
    .trimEnd()
    .split(/\r?\n/);
  if (lines.length % 2) throw Error("DXF 群組碼與資料行不成對。");
  const groups = [];
  for (let i = 0; i < lines.length; i += 2) {
    const code = lines[i].trim();
    if (!/^-?\d+$/.test(code)) throw Error("無效的 DXF 群組碼，行 " + (i + 1));
    groups.push([Number(code), lines[i + 1].trim()]);
  }
  let section = "",
    entity = null,
    unit = 0,
    ended = false;
  const entities = [];
  for (let i = 0; i < groups.length; i++) {
    const [k, v] = groups[i];
    if (k === 0 && v === "SECTION") {
      if (section || groups[i + 1]?.[0] !== 2)
        throw Error("DXF SECTION 格式錯誤。");
      section = groups[++i][1];
      continue;
    }
    if (k === 0 && v === "ENDSEC") {
      section = "";
      entity = null;
      continue;
    }
    if (k === 0 && v === "EOF") {
      ended = true;
      break;
    }
    if (
      section === "HEADER" &&
      k === 9 &&
      v === "$INSUNITS" &&
      groups[i + 1]?.[0] === 70
    )
      unit = Number(groups[i + 1][1]);
    if (section !== "ENTITIES") continue;
    if (k === 0) {
      if (!["LINE", "LWPOLYLINE", "ARC", "CIRCLE"].includes(v))
        throw Error("尚未支援的 DXF 圖元：" + v + "。請先轉為平面線段或圓弧。");
      entity = { type: v, fields: [] };
      entities.push(entity);
    } else if (entity) entity.fields.push([k, v]);
  }
  if (!ended || section || !entities.length || entities.length > 128)
    throw Error("需要完整 DXF 檔案，且 ENTITIES 內須有 1 至 128 條路徑。");
  const target = unitOverride === "auto" ? unit : unitOverride === "mm" ? 4 : 1;
  if (![1, 4].includes(target))
    throw Error("此圖未指定 mm 或 inch，請選擇圖面單位。");
  const scale = target === 4 ? 1 : 25.4;
  function number(s) {
    if (s === undefined || s.trim() === "" || !Number.isFinite(Number(s)))
      throw Error("DXF 座標值無效。");
    return Number(s);
  }
  return entities.map(({ type, fields }) => {
    const all = (k) =>
      fields.filter(([code]) => code === k).map(([, s]) => number(s));
    const one = (k, defaultValue) => {
      const v = all(k);
      if (v.length === 1) return v[0];
      if (!v.length && defaultValue !== undefined) return defaultValue;
      throw Error("DXF 缺少或重複群組 " + k);
    };
    if (
      [30, 31, 38, 39, 40, 41, 42, 43, 210, 220, 230].some((k) => {
        if (k === 40 && ["ARC", "CIRCLE"].includes(type)) return false;
        return all(k).some((v) => Math.abs(v - (k === 230 ? 1 : 0)) > 1e-9);
      })
    )
      throw Error(
        "請使用 XY 平面零厚度中心線；含寬度、凸度或傾斜座標系的圖元須先轉換。",
      );
    let points = [];
    if (type === "LINE")
      points = [
        [one(10), one(20)],
        [one(11), one(21)],
      ];
    else if (type === "LWPOLYLINE") {
      const x = all(10),
        y = all(20);
      if (x.length !== one(90) || x.length !== y.length)
        throw Error("多段線頂點數不一致。");
      points = x.map((v, i) => [v, y[i]]);
      if (one(70, 0) & 1) points.push([...points[0]]);
    } else {
      const x = one(10),
        y = one(20),
        radius = one(40);
      if (radius <= 0) throw Error("DXF 圓弧半徑無效。");
      const start = type === "CIRCLE" ? 0 : one(50),
        finish = type === "CIRCLE" ? 360 : one(51);
      const span =
        type === "CIRCLE" ? 360 : (((finish - start) % 360) + 360) % 360;
      if (span <= 0) throw Error("DXF 圓弧角度無效。");
      const maxAngle = Math.min(
        Math.PI / 8,
        2 * Math.acos(Math.max(-1, 1 - 0.01 / (radius * scale))),
      );
      const count = Math.ceil((span * Math.PI) / 180 / maxAngle);
      if (count + 1 > 512)
        throw Error("圓弧在 0.01 mm 弦差下超過單一路徑頂點上限。");
      for (let i = 0; i <= count; i++) {
        const a = ((start + (span * i) / count) * Math.PI) / 180;
        points.push([x + radius * Math.cos(a), y + radius * Math.sin(a)]);
      }
    }
    if (points.length < 2 || points.length > 512)
      throw Error("每條中心線須有 2 至 512 個點。");
    return {
      points: points.map((p) => p.map((v) => v * scale)),
      depth_mm: depth,
    };
  });
}
