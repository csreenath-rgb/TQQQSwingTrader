const fs = require("fs"), path = require("path");
const root = __dirname;
const rd = f => fs.readFileSync(path.join(root, f), "utf8");
const eng = rd("src/engine.js"), ui = rd("src/ui.js"), data = rd("data/strategy_data.json"), tpl = rd("src/template.html");
const { versions } = JSON.parse(rd("data/versions.json"));
if (!Array.isArray(versions) || versions.some(v => !v || !v.id || !v.name || !v.params || typeof v.params !== "object")) {
  throw new Error("Expected a dashboard versions export in data/versions.json");
}
const comparisons = JSON.parse(rd("data/comparison_versions.json"));
const seededUI = ui.replace("/*__COMPARISONS__*/[]", () => JSON.stringify(comparisons).replace(/</g, "\\u003c")).replace("/*__VERSIONS__*/[]", () => JSON.stringify(versions).replace(/</g, "\\u003c"));
const backup = require("esbuild").buildSync({
  entryPoints: [path.join(root, "backup/browser.ts")], bundle: true, globalName: "StrategyBackup",
  minify: true, write: false, target: "es2022"
}).outputFiles[0].text;
const shadow = require("esbuild").buildSync({
  entryPoints:[path.join(root,"shadow/browser.ts")],bundle:true,globalName:"ShadowTracker",
  minify:true,write:false,target:"es2022"
}).outputFiles[0].text;
const html = tpl.replace("/*__ENGINE__*/", () => eng).replace("/*__DATA__*/", () => data).replace("/*__UI__*/", () => backup + "\n" + shadow + "\n" + seededUI);
fs.mkdirSync(path.join(root, "public"), { recursive: true });
fs.writeFileSync(path.join(root, "public/index.html"), html);
fs.writeFileSync(path.join(root, "index.html"), html);
console.log("Built index.html (" + html.length + " bytes)");
