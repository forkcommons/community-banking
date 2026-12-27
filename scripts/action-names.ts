// Checks that every action has a plain name. Without one, the page "Second person" shows the code name.
// Usage: node scripts/action-names.ts      (ends with an error when a name is missing)
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";

const web = fileURLToPath(new URL("../apps/web/src", import.meta.url));
const folder = await mkdtemp(join(tmpdir(), "cb-names-")), out = join(folder, "names.mjs");
try {
  await build({ stdin: { contents: 'import "./pages.tsx"; import { AREAS } from "./areas/index.ts"; import { ACTION } from "./words.ts"; export const names = Object.assign({}, ACTION, ...AREAS.map((a) => a.actions ?? {}));', resolveDir: web, loader: "ts" },
    bundle: true, format: "esm", platform: "node", outfile: out, loader: { ".css": "empty" }, jsx: "automatic", define: { "import.meta.env": "{}" },
    banner: { js: 'import { createRequire } from "node:module"; const require = createRequire(import.meta.url);' }, logLevel: "error", nodePaths: [fileURLToPath(new URL("../apps/web/node_modules", import.meta.url))] });
  const { names } = (await import(pathToFileURL(out).href)) as { names: Record<string, string> };
  process.env["CB_SECRET_KEY"] ??= "ab".repeat(32); // only so that the server's files load
  const { COMMANDS } = await import("../apps/server/src/commands.ts");
  await import("../apps/server/src/areas/index.ts");
  const all = Object.keys(COMMANDS), missing = all.filter((k) => !names[k]);
  console.log(`${all.length} actions, ${missing.length} without a plain name${missing.length ? ": " + missing.join(", ") : ""}`);
  if (missing.length) process.exitCode = 1;
} finally { await rm(folder, { recursive: true, force: true }); }
