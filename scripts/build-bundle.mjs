// Build a single-file Worker bundle (logic + frontend embedded) for
// deploying through the Cloudflare API without a separate assets upload.
// Usage: node scripts/build-bundle.mjs  ->  dist/worker-bundle.js
import { readFile, writeFile, mkdir } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const logic = (await readFile(path.join(root, "src/room-logic.js"), "utf8"))
  .replace(/^export /gm, "");
const worker = (await readFile(path.join(root, "src/worker.js"), "utf8"))
  .replace(/import \{[\s\S]*?\} from "\.\/room-logic\.js";/, "")
  .replace("export class BuzzerRoom", "class BuzzerRoom")
  .replace("export default {", "const handler = {")
  .replace("return env.ASSETS.fetch(request);", `
    if (url.pathname === "/" || url.pathname === "/index.html")
      return new Response(INDEX_HTML, { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" } });
    if (url.pathname === "/qrcode.js")
      return new Response(QR_JS, { headers: { "content-type": "text/javascript; charset=utf-8", "cache-control": "public, max-age=86400" } });
    return new Response("not found", { status: 404 });`);
const html = await readFile(path.join(root, "public/index.html"), "utf8");
const qr = await readFile(path.join(root, "public/qrcode.js"), "utf8");

const bundle = [
  `const INDEX_HTML = ${JSON.stringify(html)};`,
  `const QR_JS = ${JSON.stringify(qr)};`,
  logic,
  worker,
  "export { BuzzerRoom };",
  "export default handler;",
].join("\n");
await mkdir(path.join(root, "dist"), { recursive: true });
await writeFile(path.join(root, "dist/worker-bundle.js"), bundle);
console.log("dist/worker-bundle.js", bundle.length, "bytes");
