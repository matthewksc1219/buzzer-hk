// Bundle local server + frontend into one CJS file for Node SEA packaging.
import { readFile, writeFile, mkdir } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const logic = (await readFile(path.join(root,"src/room-logic.js"),"utf8"))
  .replace(/^export /gm,"");
let server = await readFile(path.join(root,"local/server.mjs"),"utf8");
server = server
  .replace(/^import[\s\S]*?;$/gm,"")
  .replace(/const __dirname = .*$/m,"const __dirname = process.cwd();")
  .replace(/const publicDir = .*$/m,'const publicDir = require("node:path").join(process.cwd(),"public");')
  .replace(/if \(process\.argv\[1\][\s\S]*$/,"startServer();\n");
const assets = {};
for (const name of ["index.html","qrcode.js","manifest.json","sw.js","icon.svg"])
  assets[name] = await readFile(path.join(root,"public",name),"utf8");
const bundle = [
  'const http = require("node:http");',
  'const { readFile } = require("node:fs/promises");',
  'const path = require("node:path");',
  'const { networkInterfaces } = require("node:os");',
  `globalThis.__BUZZER_ASSETS__ = ${JSON.stringify(assets)};`,
  logic, server,
].join("\n");
await mkdir(path.join(root,"dist"),{recursive:true});
await writeFile(path.join(root,"dist/local-bundle.cjs"),bundle);
console.log("dist/local-bundle.cjs", bundle.length, "bytes");
