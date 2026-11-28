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

// Screen-space indicator for the positive axes of the displayed CAD geometry.
function mountCoordinateAxes(host) {
  const node = tag => document.createElementNS("http://www.w3.org/2000/svg", tag);
  const svg = node("svg");
  svg.setAttribute("class", "cad-axes");
  svg.setAttribute("viewBox", "-48 -48 96 96");
  svg.setAttribute("role", "img");
  svg.setAttribute("aria-label", "座標軸方向：X、Y、Z");
  const axes = ["X", "Y", "Z"].map((name, i) => {
    const group = node("g"), arrow = node("path"), label = node("text");
    group.style.color = ["#ff9189", "#8cdd9a", "#8bbdff"][i];
    label.textContent = name;
    group.append(arrow, label);
    svg.append(group);
    const vector = [0, 0, 0];
    vector[i] = 1;
    return {vector, arrow, label};
  });
  host.append(svg);
  return project => {
    const labels = [];
    for (const {vector, arrow, label} of axes) {
      const [x, y, depth] = project(vector);
      const radial = Math.hypot(x, y);
      let lx, ly;
      if (radial < 0.12) {
        // A circle with a dot points toward the viewer; a cross points away.
        const ring = "M4 0a4 4 0 1 0 -8 0a4 4 0 1 0 8 0";
        arrow.setAttribute("d", ring + (depth > 0 ? "M-0.4 0h0.8" : "M-2 -2l4 4m0 -4l-4 4"));
        lx = 8; ly = 9;
      } else {
        const u = x / radial, v = y / radial, tx = 30*x, ty = 30*y;
        const ax = tx - 5*u, ay = ty - 5*v;
        arrow.setAttribute("d", `M0 0L${tx} ${ty}M${ax-3*v} ${ay+3*u}L${tx} ${ty}L${ax+3*v} ${ay-3*u}`);
        lx = tx + 8*u; ly = ty + 8*v;
        // In oblique views two projected axes can point along the same ray.
        if (labels.some(([px, py]) => Math.hypot(px-lx, py-ly) < 12)) {
          lx -= 12*v; ly += 12*u;
        }
      }
      label.setAttribute("x", lx);
      label.setAttribute("y", ly);
      labels.push([lx, ly]);
    }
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
