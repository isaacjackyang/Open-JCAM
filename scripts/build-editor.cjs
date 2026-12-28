const fs = require("node:fs");
const path = require("node:path");
const Ajv2020 = require("ajv/dist/2020");
const standalone = require("ajv/dist/standalone").default;
const esbuild = require("esbuild");

const root = path.join(__dirname, "..");
const read = (file) => fs.readFileSync(path.join(root, file), "utf8");
const schema = JSON.parse(read("schemas/setup.schema.json"));
const ajv = new Ajv2020({ strict: false, code: { source: true } });
function browserValidator(spec,globalName) {
const validator = standalone(ajv, ajv.compile(spec));
return esbuild.buildSync({
  stdin: { contents: validator, resolveDir: root, sourcefile: "validator.cjs" },
  bundle: true,
  write: false,
  minify: true,
  legalComments: "inline",
  platform: "browser",
  format: "iife",
  globalName,
}).outputFiles[0].text;
}
const bundle=browserValidator(schema,'CAM_VALIDATE');
const cadValidator=browserValidator(JSON.parse(read("schemas/part.schema.json")).properties.cad,'CAM_VALIDATE_CAD');
const license = read("node_modules/ajv/LICENSE").replaceAll("*/", "* /");
const viewport = esbuild.buildSync({
  entryPoints: [path.join(root, "ui/viewport.js")],
  bundle: true,
  write: false,
  minify: true,
  format: "iife",
  globalName: "CAM_VIEW",
}).outputFiles[0].text;
const wasm = fs
  .readFileSync(
    path.join(root, "rust/target/wasm32-unknown-unknown/release/axiscam.wasm"),
  )
  .toString("base64");
const example = JSON.parse(read("examples/slot.project.json"));
const localeIndex = JSON.parse(read("ui/locales/languages.json"));
const requiredMessages = require("./ui-messages.cjs").inventory();
const languagePacks = {};
for (const [code, entry] of Object.entries(localeIndex.languages)) {
  if (code === localeIndex.default && !entry.file) continue;
  if (!entry.file) throw new Error("Missing locale file for "+code);
  const pack = JSON.parse(read(path.join("ui/locales", entry.file)));
  for (const key of requiredMessages) {
    if (typeof pack[key] !== "string" || !pack[key].trim())
      throw new Error(code+" is missing a UI message: "+key);
    const slots = text => (text.match(/\{\w+\}/g) || []).sort().join(",");
    if (slots(key) !== slots(pack[key])) throw new Error(code+" has mismatched placeholders: "+key);
  }
  languagePacks[code] = pack;
}
const script = [
  "const UI_LANGUAGES="+JSON.stringify(localeIndex)+";const UI_MESSAGES="+JSON.stringify(languagePacks)+";",
  read("ui/i18n.js"),
  read("ui/recovery.js"),
  read("ui/inspection.js"),
  read("ui/method-browser.js"),read("ui/milling.js"),
  read("ui/edit-review.js"),
  read("ui/sketch-geometry.js"),read("ui/sketch-projection.js"),
  read("ui/sketch-constraints.js"),read("ui/sketch-modify.js"),read("ui/sketch-engrave.js"),
  read("ui/selection-groups.js"),read("ui/sketch-workbench.js"),
  read("ui/path-editor.js"),read("ui/manufacturing-model.js"),
  read("ui/production-core.js"),read("ui/inspection-plan.js"),read("ui/finish-tools.js"),read("ui/sheet-nesting.js"),read("ui/nc-review.js"),read("ui/production.js"),
  "const FACTORY_DEMO="+read("docs/demos/factory/two-side.cad.json")+";",
  read("ui/factory-core.js"), read("ui/factory-holding.js"), read("ui/factory-blank.js"),
  read("ui/factory-program.js"), read("ui/factory-sheet.js"), read("ui/factory.js"),
  read("ui/feed-calculator.js"),
  "const CAM_EXTRA_CORNER_METHODS="+read("data/corner-methods.json")+";",
  read("ui/corner-feed.js"),
  "const CAM_CUTTERS="+read("data/cutters.json")+";",
  "const CAM_MILL_LIBRARY="+read("examples/milling-starter.tools.json")+";",
  "const CAM_TURN_LIBRARY="+read("examples/mill-turn-starter.tools.json")+";",
  read("ui/tool-library.js"),
  read("ui/tool-presets.js"),
  read("ui/tool-exchange.js"),
  "/*! Open-JCAM 0.10 · Apache-2.0\n"+read("LICENSE")+"\n"+read("THIRD-PARTY/Rust-crates.txt").replaceAll("*/","* /")+"\n*/",
  "/*! Three.js " +
    read("node_modules/three/LICENSE").replaceAll("*/", "* /") +
    " */",
  viewport,
  "const CAM_WASM=" + JSON.stringify(wasm) + ";",
  "const CAM_EXAMPLE=" + JSON.stringify(example) + ";",
  "/*! Ajv validator runtime\n" + license + "\n*/",
  bundle,cadValidator,
  browserValidator(JSON.parse(read("schemas/part.schema.json")),"CAM_VALIDATE_PART"),
  browserValidator(JSON.parse(read("schemas/part.schema.json")).properties.tools,"CAM_VALIDATE_TOOLS"),
  browserValidator(JSON.parse(read("schemas/part.schema.json")).properties.machine,"CAM_VALIDATE_MACHINE"),
  browserValidator({type:"object",additionalProperties:false,properties:Object.fromEntries(Object.entries(schema.properties.options.properties).filter(([,v])=>v["x-scope"]==="machine"))},"CAM_VALIDATE_MACHINE_OPTIONS"),
  "const CAM_SCHEMA = " + JSON.stringify(schema) + ";",
  "const CAM_MOTION=" + read("examples/five-axis.motion.json") + ";",
  read("ui/dxf.js"),
  // The progress stage names, numbered as the WebAssembly core reports them.
  "const CAM_PROGRESS_STAGES=" + JSON.stringify(JSON.parse("[" + /PROGRESS_STAGES: &\[&str\] = &\[([^\]]*)\]/.exec(read("rust/src/lib.rs"))[1].replace(/,\s*$/, "") + "]")) + ";",
  read("ui/progress.js"),
  read("ui/machining.js"),
  read("ui/axes.js"),
  "const CAM_TURN=" +
    read("examples/xyzc.sequence.json") +
    ";const CAM_TURN_SETUP=" +
    read("examples/xyzc.setup.json") +
    ";",
  read("ui/millturn.js"),
  read("ui/compound.js"),
  "const CAM_SURFACE=" + read("examples/crown.surface.json") + ";",
  "const CAM_ORIENTATION=" + read("examples/freeform.orientation.json") + ";",
  "const CAM_CAVITY="+read("examples/cavity.orientation.json")+";",read("ui/ac-post.js"),read("ui/orientation.js"), read("ui/stl.js"), read("ui/surface.js"), "const CAM_METHODS="+read("data/methods.json")+";",read("ui/equidistant.js"),read("ui/tool-selection.js"),read("ui/method-fields.js"),read("ui/methods.js"),"const CAM_PART="+read("examples/sloped-plate.part.json")+";const CAM_SLEEVE="+read("examples/sleeve.part.json")+";const CAM_INDEXED="+read("examples/indexed-side.part.json")+";const CAM_FOURTH="+read("examples/fourth-axis.part.json")+";const CAM_COLLISION="+read("examples/sleeve-collision.part.json")+";",read("ui/setting-guides.js"),read("ui/holder-step.js"),read("ui/view-cube.js"),read("ui/cad-measure.js"),read("ui/cad-features.js"),read("ui/cad-detail.js"),read("ui/cad-view.js"),read("ui/cad-project.js"),read("ui/auto-machining.js"),read("ui/cad-rebind.js"),read("ui/cycle-time.js"),"const CAM_MATERIALS="+read("data/materials.json")+";",read("ui/cutting-data.js"),read("ui/part-forms.js"),read("ui/pass-playback.js"),read("ui/simulation-precision.js"),read("ui/stock-replay.js"),read("ui/exact-stock.js"),read("ui/link-settings.js"),read("ui/machining-region.js"),read("ui/parts.js"),read("ui/machine-components.js"),read("ui/machine-profiles.js"),read("ui/workpiece-project.js"),read("ui/project-history.js"),read("ui/scene-placement.js"),read("ui/fixture-scene.js"),read("ui/param-guides.js"),read("ui/feature-tree.js"),read("ui/hypermill-import.js"),read("ui/telemetry.js"),read("ui/spindle-import.js"),read("ui/spindle-head.js"),read("ui/dual-channel.js"),read("ui/twin-workspace.js"),read("ui/twin-view.js"),"const CAM_LATHE="+read("examples/lathe-shaft.lathe.json")+";",read("ui/lathe.js"),read("ui/editor.js"),
].join("\n");
const styles = ["twin-workspace","milling","compound","method-browser","auto-review","edit-review","turning-review","feed-calculator","corner-feed","tool-library","tool-presets","tool-exchange","sketch-workbench","path-editor","manufacturing-model","production","nc-review","factory"]
  .map(name=>read("ui/"+name+".css")).join("\n");
const html = read("ui/index.html").replace("</style>",()=>styles+"</style>").replace(
  "<!-- BUNDLE -->",
  () => "<script>" + script.replace(/<\/script/gi, "<\\/script") + "</script>",
);
const target = process.argv[2] || path.join(root, "dist", "Open-JCAM-Setup.html");
fs.mkdirSync(path.dirname(target), { recursive: true });
// Normalize text from mixed Windows checkouts to the repository's HTML line endings.
fs.writeFileSync(target, html.replaceAll("\r\n", "\n"));
