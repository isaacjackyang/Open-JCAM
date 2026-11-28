// Locale packs translate presentation only. Text used as a document identifier,
// user input, NC or JSON must be bound as an argument or marked translate="no".
const uiLanguageKey = "open-jcam.ui.language";
let uiLanguage = UI_LANGUAGES.default;
const uiBindings = new WeakMap();
const uiOriginals = new WeakMap();
const uiAttributes = ["aria-label", "aria-description", "title", "placeholder", "alt"];
const uiExcluded = 'script, style, [translate="no"]';
const uiRawContents = 'textarea, pre, code';
const uiRedraw = new WeakMap();
const uiPhraseMatchers = new Map();
function uiText(value, args = {}) {
  const source = String(value);
  const pack = UI_MESSAGES[uiLanguage];
  let message = source;
  if (pack && Object.hasOwn(pack,source.trim())) {
    message = source.replace(source.trim(), () => pack[source.trim()]);
  } else if (pack && /\p{Script=Han}/u.test(source)) {
    // Existing views assemble metrics, units and schema captions from catalog
    // phrases. Prefer the longest complete phrase in this display-only path.
    if (!uiPhraseMatchers.has(uiLanguage)) {
      const escape = key => key.replace(/[.*+?^${}()|[\]\\]/g,"\\$&");
      const keys = Object.keys(pack).filter(k => !k.includes("{")).sort((a,b)=>b.length-a.length);
      uiPhraseMatchers.set(uiLanguage,new RegExp(keys.map(escape).join("|"),"gu"));
    }
    const rules=UI_LANGUAGES.languages[uiLanguage];
    message = source.replace(uiPhraseMatchers.get(uiLanguage),(key,at) => {
      const before = source[at-1] || "", after = source[at+key.length] || "";
      const space = char => /[\p{L}\p{N}]/u.test(char) ? (rules.phraseSeparator ?? "") : "";
      return space(before) + pack[key] + space(after);
    });
    for (const [from,to] of Object.entries(rules.punctuation ?? {}))
      message = message.replaceAll(from,to);
    message = message.replace(/ {2,}/g," ");
  }
  return message.replace(/\{(\w+)\}/g,(all,name)=>Object.hasOwn(args,name)?String(args[name]):all);
}
function uiBind(node, key, args) {
  const update = () => {
    const result = uiText(key,args());
    if(node.textContent !== result) node.textContent = result;
  };
  node.translate = false;
  uiBindings.set(node,update);
  update();
  return node;
}
function uiVerbatim(node) { node.setAttribute("translate","no"); return node; }
function uiTranslateNode(node) {
  if (node.nodeType === Node.ELEMENT_NODE) {
    const binding = uiBindings.get(node);
    if(binding){binding();return;}
    if(node.matches(uiExcluded))return;
    for(const name of uiAttributes) {
      if(node.hasAttribute(name)) uiTranslateValue(node,name,node.getAttribute(name),v=>node.setAttribute(name,v));
    }
    if(!node.matches(uiRawContents))for(const child of node.childNodes)uiTranslateNode(child);
  } else if(node.nodeType === Node.TEXT_NODE) {
    uiTranslateValue(node,"text",node.data,v=>{node.data=v;});
  }
}
function uiTranslateValue(node,key,current,write) {
  const previous=uiOriginals.get(node)?.get(key);
  const source=previous && current===previous.display ? previous.source : current;
  const display=uiText(source);
  if(display===current && !previous)return;
  if(!uiOriginals.has(node))uiOriginals.set(node,new Map());
  uiOriginals.get(node).set(key,{source,display});
  if(current!==display)write(display);
}
function initializeUiLanguage() {
  const select=document.getElementById("ui-language");
  for(const [id,language] of Object.entries(UI_LANGUAGES.languages))
    select.add(new Option(language.name,id));
  const nativeWorkbench = location.hostname==="127.0.0.1" && !!document.querySelector('meta[name="axiscam-step"]');
  const cookieName="open_jcam_ui_language=";
  try {
    // START_UI uses a fresh loopback port. Browser cookies follow the host
    // across those launches, while localStorage is scoped to a single port.
    const cookie=nativeWorkbench && document.cookie.split("; ").find(c=>c.startsWith(cookieName));
    const saved=cookie ? cookie.slice(cookieName.length) : localStorage.getItem(uiLanguageKey);
    if(Object.hasOwn(UI_LANGUAGES.languages,saved))uiLanguage=saved;
  } catch { /* Storage may be unavailable for a standalone file. */ }
  function refresh() {
    document.documentElement.lang=uiLanguage;
    select.value=uiLanguage;
    uiTranslateNode(document.documentElement);
    for(const canvas of document.querySelectorAll("canvas"))uiRedraw.get(canvas)?.();
  }
  select.onchange=()=>{
    uiLanguage=select.value;
    try {
      if(nativeWorkbench)document.cookie=cookieName+uiLanguage+"; Max-Age=31536000; Path=/; SameSite=Strict";
      localStorage.setItem(uiLanguageKey,uiLanguage);
    } catch { /* Session preference still applies. */ }
    refresh();
  };
  refresh();
  const observer = new MutationObserver(records=>{
    if(uiLanguage===UI_LANGUAGES.default)return;
    for(const r of records) {
      const owner=r.target.nodeType===Node.ELEMENT_NODE?r.target:r.target.parentElement;
      if(!owner||!owner.isConnected||owner.closest(uiExcluded))continue;
      if(r.type!=="attributes" && owner.closest(uiRawContents))continue;
      if(r.type==="childList") {
        for(const n of r.addedNodes)if(n.isConnected)uiTranslateNode(n);
      } else if(r.type==="attributes") {
        if(owner.hasAttribute(r.attributeName))uiTranslateValue(owner,r.attributeName,owner.getAttribute(r.attributeName),v=>owner.setAttribute(r.attributeName,v));
      } else uiTranslateNode(r.target);
    }
  });
  observer.observe(document.documentElement,{subtree:true,childList:true,characterData:true,attributes:true,attributeFilter:uiAttributes});
}
