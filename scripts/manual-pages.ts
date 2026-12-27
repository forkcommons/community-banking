// Writes docs/manual/every-page.md from the words that the screens show, so that the manual and the program say the same.
// Usage: node scripts/manual-pages.ts
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { build } from "esbuild";

interface Page { id: string; group: string; name: string; asks: string; who?: string[]; kinds?: string[]; explain: { what: string; why: string; go: string; words: [string, string][] } }
const root = new URL("../", import.meta.url), folder = await mkdtemp(join(tmpdir(), "cb-manual-")), out = join(folder, "pages.mjs");
const source = `import "./pages.tsx"; import { AREAS } from "./areas/index.ts"; import { explain, GROUPS, PAGES, ROLES } from "./words.ts";
export const groups = GROUPS, roles = ROLES;
export const pages = [...PAGES.map((p) => ({ ...p, explain: explain(p.id, "bank") })), ...AREAS.flatMap((a) => a.pages ?? []).map((p) => ({ id: p.id, group: p.group, name: p.name, asks: p.asks, who: p.who, kinds: p.kinds, explain: p.explain(p.kinds?.[0] ?? "bank") }))];`;
await build({ stdin: { contents: source, resolveDir: new URL("apps/web/src", root).pathname.replace(/^\/([A-Z]:)/, "$1"), loader: "ts" }, bundle: true, format: "esm", platform: "node", outfile: out, loader: { ".css": "empty" }, jsx: "automatic", define: { "import.meta.env": "{}" }, banner: { js: 'import { createRequire } from "node:module"; const require = createRequire(import.meta.url);' } });
const { groups, roles, pages } = await import(pathToFileURL(out).href) as { groups: string[]; roles: { role: string; name: string }[]; pages: Page[] };
await rm(folder, { recursive: true });
const job = (r: string): string => roles.find((x) => x.role === r)?.name ?? r;
const KIND: Record<string, string> = { bank: "community bank", cu: "credit union", npo: "nonprofit-owned bank", city: "city bank" };
const text: string[] = ["# Every page", "", `All ${pages.length} staff pages of version 0.0.1, in the order of the list at the left. The words come from the program itself. \`node scripts/manual-pages.ts\` writes this file again.`, "", "Back to [the manual](README.md).", ""];
for (const g of groups) text.push(`- [${g}](#${g.toLowerCase().replaceAll(" ", "-")}): ${pages.filter((p) => p.group === g).map((p) => p.name).join(", ")}`);
for (const g of groups) {
  text.push("", `## ${g}`);
  for (const p of pages.filter((x) => x.group === g)) {
    text.push("", `### ${p.name}`, "", `**${p.asks}**`, "", `${p.explain.what} ${p.explain.why}`, "", `- **Try this:** ${p.explain.go}`, `- **Who can open it:** ${p.who ? [...new Set(p.who.map(job))].join(", ") : "every job"}`);
    if (p.kinds) text.push(`- **Only at:** ${p.kinds.map((k) => KIND[k] ?? k).join(", ")}`);
    if (p.explain.words.length) text.push(`- **Words:** ${p.explain.words.map(([w, m]) => `*${w}*: ${m}`).join(" ")}`);
  }
}
await writeFile(new URL("docs/manual/every-page.md", root), text.join("\n") + "\n");
console.log(`${pages.length} pages`);
