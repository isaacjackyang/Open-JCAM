// Catalog source is Traditional Chinese. Extract application-owned text and composed
// messages; interpolation slots are separate so locale packs can reorder arguments.
const fs = require("node:fs");
const path = require("node:path");
const acorn = require("acorn");
const root = path.join(__dirname, "..");
const han = /\p{Script=Han}/u;
function inventory() {
  const keys = new Set();
  function record(s) {
    if (typeof s === "string" && han.test(s) && !s.includes('[aria-label='))
      keys.add(s.trim());
  }
  function walk(n) {
    if (!n || typeof n !== "object") return;
    if (n.type === "Literal") record(n.value);
    if (n.type === "TemplateElement") record(n.value.cooked);
    for (const child of Object.values(n)) if (typeof child === "object") walk(child);
  }
  const dir = path.join(root,"ui");
  for (const name of fs.readdirSync(dir).filter(n=>n.endsWith(".js") && n!=="i18n.js"))
    walk(acorn.parse(fs.readFileSync(path.join(dir,name),"utf8"),{ecmaVersion:"latest",sourceType:"module"}));
  const html = fs.readFileSync(path.join(dir,"index.html"),"utf8");
  for (const m of html.matchAll(/>([^<>]+)</g)) record(m[1]);
  for (const m of html.matchAll(/(?:aria-label|title|placeholder)="([^"]+)"/g)) record(m[1]);
  function data(obj) {
    if (typeof obj === "string") record(obj);
    else if (obj && typeof obj === "object")
      for (const [k,v] of Object.entries(obj)) {record(k);data(v);}
  }
  for (const file of ["schemas/setup.schema.json","data/methods.json","data/materials.json","data/capabilities.json","data/cutters.json"])
    data(JSON.parse(fs.readFileSync(path.join(root,file),"utf8")));
  return [...keys].sort();
}
module.exports = { inventory };
if (require.main === module) process.stdout.write(JSON.stringify(inventory(),null,2)+"\n");
