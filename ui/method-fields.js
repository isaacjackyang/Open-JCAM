// The planner only receives typed values. Keep incomplete input with its draft,
// outside the serializable project, and validate only currently editable fields.
const methodRawInputs = new WeakMap();
const methodRates = ["feed_mm_min", "entry_feed_mm_min", "spindle_rpm"];
// Beyond region-capable milling, certain fixed-axis methods also emit
// ordinary XYZ cutting strokes. Do not include synchronized or rotary moves.
function supportsCornerSlowdown(key,op) {
  return !op?.indexed_ac_options?.length &&
    (!!CAM_METHODS.methods[key]?.machining_region || CAM_EXTRA_CORNER_METHODS.includes(key));
}
const methodCutKeys = new Set([...methodRates, "step", "down", "surface_step", "peck"]);
function rawInputsFor(owner) {
  if (!methodRawInputs.has(owner)) methodRawInputs.set(owner, new Map());
  return methodRawInputs.get(owner);
}
function checkMethodValue(value, def, path = "") {
  function fail(reason) { throw Error([path, uiText(reason)].filter(Boolean).join(" · ")); }
  if (def.enum && !def.enum.includes(value)) fail("請檢查選項");
  switch (def.type) {
    case "array":
      if (!Array.isArray(value)) fail("需要陣列");
      if (value.length < def.minItems || value.length > def.maxItems)
        fail(uiText("項目數量須為 {min} 至 {max}", {min:def.minItems, max:def.maxItems}));
      if (def.items) value.forEach((v,i) => checkMethodValue(v, def.items, path + "[" + i + "]"));
      break;
    case "object":
      if (!value || Array.isArray(value) || typeof value !== "object") fail("需要物件");
      for (const k of def.required ?? []) if (!Object.hasOwn(value,k)) fail(uiText("缺少欄位 {key}", {key:k}));
      for (const [k,v] of Object.entries(value)) {
        if (Object.hasOwn(def.properties ?? {},k)) checkMethodValue(v,def.properties[k],path+"."+k);
        else if (def.additionalProperties === false) fail(uiText("未知欄位 {key}", {key:k}));
      }
      break;
    case "integer":
    case "number":
      if (!Number.isFinite(value)) fail("請輸入數值");
      if (def.type === "integer" && !Number.isInteger(value)) fail("請輸入整數");
      if (value < def.minimum) fail(uiText("最小值為 {value}", {value:def.minimum}));
      if (value > def.maximum) fail(uiText("最大值為 {value}", {value:def.maximum}));
      break;
    case "boolean":
    case "string":
      if (typeof value !== def.type) fail("資料型別錯誤");
  }
}
function methodGroup(host, title) {
  const group = propertySection(host, title);
  group.classList.add("method-group");
  return group;
}
function methodField(host, owner, key, def, errors, changed, options = {}) {
  const title = def.title || key, raw = rawInputsFor(owner);
  const complex = ["array","object"].includes(def.type);
  const input = el(def.enum ? "select" : complex ? "textarea" : "input");
  input.dataset.param = key;
  input.setAttribute("aria-label", title);
  if (def.enum) choices(input, Object.fromEntries(def.enum.map(v => [v,def["x-labels"]?.[v] ?? v])), owner[key]);
  else if (complex) { input.rows = 3; input.spellcheck = false; }
  else {
    input.type = "number";
    input.step = def.type === "integer" ? 1 : "any";
    if (def.minimum !== undefined) input.min = def.minimum;
    if (def.maximum !== undefined) input.max = def.maximum;
  }
  input.required = true;
  input.disabled = !!options.locked;
  if (input.disabled) input.title = "依所選材料計算，可切換成手動設定";
  const saved = () => complex ? JSON.stringify(owner[key]) : owner[key] ?? def.default ?? "";
  input.value = input.disabled ? saved() : raw.get(key) ?? saved();
  const wrap = el("span", undefined, "orca-input");
  wrap.append(input);
  const unit = complex ? "" : splitUnit(title)[1];
  if (unit) wrap.append(el("span",unit,"orca-unit"));
  const caption = uiBind(el("span"), "{label}", () => ({label: complex ? uiText(title) : splitUnit(uiText(title))[0]}));
  const row = propertyRow(host, caption, wrap, undefined, key, title);
  row.classList.add("method-field");
  if (complex) row.classList.add("method-geometry");
  const message = el("small",undefined,"field-error");
  message.id = "param-error-" + key;
  input.setAttribute("aria-describedby",message.id);
  row.append(message);
  const restore = el("button","↶","orca-reset");
  restore.type = "button";
  restore.title = "還原上次有效值";
  restore.setAttribute("aria-label", "還原上次有效值");
  row.querySelector(".orca-value").append(restore);
  function validate(commit) {
    let reason = "";
    if (!input.disabled) {
      try {
        const value = def.enum ? input.value : complex ? JSON.parse(input.value) : input.valueAsNumber;
        checkMethodValue(value, def);
        if (commit) owner[key] = value;
        raw.delete(key);
      } catch (e) {
        raw.set(key,input.value);
        reason = e instanceof SyntaxError ? uiText("JSON 格式錯誤") : e.message;
      }
    }
    if (reason) errors.set(key, uiText(title) + " · " + reason);
    else errors.delete(key);
    message.textContent = reason;
    restore.hidden = !reason;
    input.setAttribute("aria-invalid", String(!!reason));
    if (commit) changed(key);
  }
  restore.onclick = e => {
    e.preventDefault();
    input.value = saved();
    input.dispatchEvent(new Event("input", {bubbles:true}));
    input.focus();
  };
  input.oninput = () => validate(true);
  if (!complex || raw.has(key)) validate(false);
  else restore.hidden = true;
  return input;
}
