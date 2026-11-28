// The presence of holder_front_step enables a square shoulder. Both dimensions
// are measured on the holder side of the stickout endpoint.
function holderStepError(tool) {
  const step = tool.holder_front_step;
  if (step && !(step.diameter_mm > 0 && step.diameter_mm < tool.holder_diameter_mm &&
                step.length_mm > 0 && step.length_mm < tool.holder_length_mm))
    return "前段直徑須小於刀柄外徑，前段長度須小於刀柄總長。";
  const depth = tool.holder_chamfer_mm ?? 0;
  if (depth > 0 && !(depth <= (step?.length_mm ?? tool.holder_length_mm) &&
      depth * Math.tan((tool.holder_chamfer_angle_deg ?? 45) * Math.PI / 180) <=
      (step?.diameter_mm ?? tool.holder_diameter_mm) / 2 + 1e-9))
    return "前端導角超出刀柄前端的直徑或長度。";
  return "";
}

function holderStepEditor(host, tool, changed = () => {}) {
  const group = el("div", undefined, "holder-step"), label = el("label", "兩段直徑刀柄"), toggle = el("input");
  toggle.type = "checkbox"; label.prepend(toggle); group.append(label); host.append(group);
  const dimensions = el("div", undefined, "grid");
  group.append(dimensions);
  function field(title) {
    const label = el("label", title), input = el("input");
    input.type = "number"; input.min = "0.01"; input.max = "1000"; input.step = "any"; input.required = true;
    label.append(input); dimensions.append(label); input.oninput = changed;
    return input;
  }
  const diameter = field("前段小徑 mm"), length = field("前段長度（含導角）mm");
  dimensions.append(el("p", "刀柄外徑為後段大徑。前段從刀柄端面量到直角肩部。"));
  function refresh() {
    dimensions.hidden = !toggle.checked;
    diameter.disabled = length.disabled = !toggle.checked || toggle.disabled;
  }
  function set(step) {
    toggle.checked = !!step;
    diameter.value = step?.diameter_mm ?? (tool.holder_diameter_mm || 16) / 2;
    length.value = step?.length_mm ?? (tool.holder_length_mm || 24) / 2;
    refresh();
  }
  set(tool.holder_front_step);
  toggle.onchange = () => { refresh(); changed(); };
  return {
    set,
    enable(enabled) { toggle.disabled = !enabled; refresh(); },
    apply(target) {
      if (toggle.checked) target.holder_front_step = {diameter_mm: diameter.valueAsNumber, length_mm: length.valueAsNumber};
      else delete target.holder_front_step;
    }
  };
}
