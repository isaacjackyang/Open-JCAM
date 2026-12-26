// Undo and redo for workpiece project edits. Each render of the project pages
// records the project as JSON when it differs from the newest entry; the
// imported CAD model is kept by reference so large tessellations are not copied.
const projectHistory = {past: [], future: [], current: null};
const projectHistoryLimit = 60;
function projectHistoryEntry(part) {
  const {cad, ...rest} = part;
  return {text: JSON.stringify(rest), cad};
}
function recordProjectHistory() {
  const next = projectHistoryEntry(partDraft), h = projectHistory;
  if (h.current && h.current.text === next.text && h.current.cad === next.cad) return;
  if (h.current) {
    h.past.push(h.current);
    if (h.past.length > projectHistoryLimit) h.past.shift();
    h.future = [];
  }
  h.current = next;
}
// Loading or creating a different project starts a fresh history.
function resetProjectHistory() {
  projectHistory.past = [];
  projectHistory.future = [];
  projectHistory.current = null;
}
function restoreProjectHistory(entry) {
  const part = JSON.parse(entry.text);
  if (entry.cad) part.cad = entry.cad;
  const model = cadModel;
  carryToolpathDrafts(partDraft, part);
  partDraft = part;
  // A model viewed without being bound to the project stays open.
  cadModel = part.tool_library_name ? part.cad ?? null : model ?? part.cad ?? null;
  if (cadModel) cadDeflection = cadModel.deflection_mm;
  cadRevision++;
  partSelected = Math.max(0, Math.min(partSelected, part.operations.length - 1));
  if (treeSelection?.kind === "op" && treeSelection.index >= part.operations.length) treeSelection = null;
  if (sceneSelection && !sceneSelection.startsWith("primary-") && sceneSelection !== "__workpiece" &&
      !(part.scene_objects ?? []).some(o => o.id === sceneSelection)) sceneSelection = null;
  partTicket++;
  projectHistory.current = entry;
  render();
}
// Edits that change the project without a re-render (a renamed part, a toggled
// option) are recorded on their change event and before every undo or redo.
let projectHistoryControls = null;
function refreshProjectHistoryButtons() {
  if (!projectHistoryControls?.undo.isConnected) return;
  projectHistoryControls.undo.disabled = !projectHistory.past.length;
  projectHistoryControls.redo.disabled = !projectHistory.future.length;
}
document.addEventListener("change", () => {
  if ((page !== 11 && page !== 12) || !projectHistory.current) return;
  recordProjectHistory();
  refreshProjectHistoryButtons();
});
function undoProject() {
  const h = projectHistory;
  recordProjectHistory();
  if (!h.past.length) return false;
  h.future.push(h.current);
  restoreProjectHistory(h.past.pop());
  note("已復原上一個工件修改。");
  return true;
}
function redoProject() {
  const h = projectHistory;
  recordProjectHistory();
  if (!h.future.length) return false;
  h.past.push(h.current);
  restoreProjectHistory(h.future.pop());
  note("已重做工件修改。");
  return true;
}
function projectHistoryButtons(parent) {
  const undo = projectButton(parent, "復原", undoProject), redo = projectButton(parent, "重做", redoProject);
  undo.title = "復原上一個工件修改（Ctrl+Z）";
  redo.title = "重做工件修改（Ctrl+Y／Ctrl+Shift+Z）";
  projectHistoryControls = {undo, redo};
  refreshProjectHistoryButtons();
}
document.addEventListener("keydown", e => {
  if (!(e.ctrlKey || e.metaKey) || e.altKey || (page !== 11 && page !== 12)) return;
  const key = e.key.toLowerCase();
  if (key !== "z" && key !== "y") return;
  // Text fields keep the browser's own undo.
  if (e.target.closest?.('textarea,[contenteditable="true"],input:not([type=checkbox]):not([type=radio]):not([type=button]):not([type=range]):not([type=file])')) return;
  if (document.querySelector("dialog[open], .sketch-active")) return;
  const done = key === "y" || e.shiftKey ? redoProject() : undoProject();
  if (done) e.preventDefault();
});
