// STL stores coordinates without a length unit. Convert only at the import boundary.
function readStl(buffer, unit) {
  const scale = { mm: 1, inch: 25.4 }[unit];
  if (!scale) throw Error("請指定 STL 單位。");
  if (buffer.byteLength > 20_000_000) throw Error("STL 檔案上限為 20 MB。");
  const data = new DataView(buffer),
    facets = [];
  function add(vertices) {
    if (facets.length >= 20000) throw Error("曲面專案上限為 20,000 個三角面。");
    for (const p of vertices)
      for (let j = 0; j < 3; j++) {
        p[j] *= scale;
        if (!Number.isFinite(p[j]) || Math.abs(p[j]) > 10000)
          throw Error("STL 座標超出範圍。");
      }
    facets.push(vertices);
  }
  if (
    buffer.byteLength >= 84 &&
    84 + 50 * data.getUint32(80, true) === buffer.byteLength
  ) {
    for (let offset = 84; offset < buffer.byteLength; offset += 50) {
      add(
        Array.from({ length: 3 }, (_, i) =>
          Array.from({ length: 3 }, (_, k) =>
            data.getFloat32(offset + 12 + i * 12 + k * 4, true),
          ),
        ),
      );
    }
  } else {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(buffer);
    const lines = text
      .split(/\r\n|\r|\n/)
      .map((l) => l.trim())
      .filter(Boolean);
    let i = 0;
    function take(pattern) {
      const match = pattern.exec(lines[i++] || "");
      if (!match) throw Error("ASCII STL 第 " + i + " 行格式錯誤。");
      return match;
    }
    while (i < lines.length) {
      take(/^solid(?:\s.*)?$/i);
      while (/^facet\s/i.test(lines[i] || "")) {
        take(/^facet\s+normal\s+\S+\s+\S+\s+\S+$/i);
        take(/^outer\s+loop$/i);
        const tri = [];
        for (let j = 0; j < 3; j++)
          tri.push(
            take(/^vertex\s+(\S+)\s+(\S+)\s+(\S+)$/i)
              .slice(1)
              .map(Number),
          );
        take(/^endloop$/i);
        take(/^endfacet$/i);
        add(tri);
      }
      take(/^endsolid(?:\s.*)?$/i);
    }
  }
  if (!facets.length) throw Error("STL 未包含三角面。");
  return facets;
}
