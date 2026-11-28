// Rotate the screen basis around the line of sight. The CAD mesh and cube share
// this orientation in both projection modes, including after a quarter turn.
function cameraProjection(yaw, alt, roll) {
  const cy = Math.cos(yaw),
    sy = Math.sin(yaw),
    ca = Math.cos(alt),
    sa = Math.sin(alt);
  const cr = Math.cos(roll),
    sr = Math.sin(roll);
  return ([x, y, z]) => {
    const along = cy * x + sy * y,
      right = cy * y - sy * x,
      down = sa * along - ca * z;
    return [
      cr * right - sr * down,
      sr * right + cr * down,
      ca * along + sa * z,
    ];
  };
}

function mountViewCube(host, orient, turn) {
  const control = el("div", undefined, "view-cube");
  control.setAttribute("role", "group");
  control.setAttribute("aria-label", "視角方塊");
  const svgNode = (tag) =>
    document.createElementNS("http://www.w3.org/2000/svg", tag);
  const svg = svgNode("svg");
  svg.setAttribute("viewBox", "-50 -50 100 100");
  const names = [
    ["左", "右"],
    ["前", "後"],
    ["下", "上"],
  ];
  const groups = [];
  // Split each visible square into a face, four edge strips and four corners.
  // The strips remain clickable even when an adjacent face is seen edge-on.
  const cuts = [-1, -0.65, 0.65, 1];
  for (let axis = 0; axis < 3; axis++)
    for (const sign of [-1, 1]) {
      const group = svgNode("g"),
        a = (axis + 1) % 3,
        b = (axis + 2) % 3;
      const point = (u, v) => {
        const p = [0, 0, 0];
        p[axis] = sign;
        p[a] = u;
        p[b] = v;
        return p;
      };
      const patches = [];
      for (let i = 0; i < 3; i++)
        for (let j = 0; j < 3; j++) {
          const poly = svgNode("polygon"),
            direction = point(i - 1, j - 1);
          const label = direction
            .map((v, k) => (v ? names[k][v > 0 ? 1 : 0] : ""))
            .join("");
          const type =
            i === 1 && j === 1 ? "面" : i !== 1 && j !== 1 ? "角" : "邊";
          const title = svgNode("title");
          title.textContent = label + type;
          poly.append(title);
          poly.setAttribute("role", "button");
          poly.setAttribute("tabindex", "0");
          poly.setAttribute("aria-label", label + type + "視角");
          poly.onclick = () => orient(direction);
          poly.onkeydown = (e) => {
            if (e.key === "Enter" || e.key === " ") {
              e.preventDefault();
              orient(direction);
            }
          };
          group.append(poly);
          patches.push([
            poly,
            [
              point(cuts[i], cuts[j]),
              point(cuts[i + 1], cuts[j]),
              point(cuts[i + 1], cuts[j + 1]),
              point(cuts[i], cuts[j + 1]),
            ],
          ]);
        }
      const text = svgNode("text");
      text.textContent = names[axis][sign > 0 ? 1 : 0];
      group.append(text);
      groups.push({ group, normal: point(0, 0), patches, text });
      svg.append(group);
    }
  control.append(svg);
  for (const [step, label, glyph] of [
    [-1, "視角向左旋轉 90°", "↶"],
    [1, "視角向右旋轉 90°", "↷"],
  ]) {
    const button = el("button", glyph, step < 0 ? "roll-left" : "roll-right");
    button.type = "button";
    button.title = label;
    button.setAttribute("aria-label", label);
    button.onclick = () => turn(step);
    control.append(button);
  }
  host.append(control);
  return (project) => {
    for (const { group, normal, patches, text } of groups) {
      const [x, y, depth] = project(normal);
      group.style.display = depth > 1e-6 ? "" : "none";
      if (depth <= 1e-6) continue;
      group.style.fill = "hsl(154 15% " + (46 + depth * 32) + "%)";
      for (const [poly, points] of patches)
        poly.setAttribute(
          "points",
          points
            .map((p) => {
              const [u, v] = project(p);
              return [u * 26, v * 26].join(",");
            })
            .join(" "),
        );
      text.setAttribute("x", x * 26);
      text.setAttribute("y", y * 26);
      text.style.display = depth > 0.28 ? "" : "none";
    }
  };
}
