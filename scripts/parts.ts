// Lists every package in pnpm-lock.yaml with its version and licence, for the safety page.
// Run: node scripts/parts.ts
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const lock = readFileSync(join(root, "pnpm-lock.yaml"), "utf8");
const start = lock.indexOf("\npackages:\n"), end = lock.indexOf("\nsnapshots:\n");
if (start < 0 || end < 0) throw new Error("pnpm-lock.yaml has no packages section");
const body = lock.slice(start, end);
const keys = [...body.matchAll(/^  '?([^'\n:]+)'?:$/gm)].map((m) => m[1]!).filter((k) => !k.startsWith("  "));
const store = join(root, "node_modules", ".pnpm");
const dirs = existsSync(store) ? readdirSync(store) : [];
const findPackageJson = (name: string, version: string): string | undefined => {
  const esc = name.replace("/", "+"), prefix = `${esc}@${version}`;
  const dir = dirs.find((d) => d === prefix || d.startsWith(`${prefix}_`) || d.startsWith(`${prefix}(`));
  if (!dir) return undefined;
  const file = join(store, dir, "node_modules", name, "package.json");
  if (!existsSync(file)) return undefined;
  const j = JSON.parse(readFileSync(file, "utf8")) as { license?: string | { type?: string } };
  return typeof j.license === "string" ? j.license : j.license?.type;
};
interface Part { name: string; version: string; license: string }
const parts: Part[] = [];
const families: Record<string, string> = {};
for (const key of keys) {
  const at = key.lastIndexOf("@"), name = key.slice(0, at), version = key.slice(at + 1);
  if (!name || !version) continue;
  const license = findPackageJson(name, version);
  if (license) {
    parts.push({ name, version, license });
    const family = name.startsWith("@") ? name.split("/")[0]! : name.replace(/-.*/, "");
    families[family] ??= license;
  } else parts.push({ name, version, license: "" });
}
// Platform packages that this computer did not install get a marked guess from their own family.
const extra: Record<string, string> = { fsevents: "MIT" }; // from registry.npmjs.org/fsevents/2.3.3
const filled = parts.map((p) => {
  if (p.license) return p;
  const family = p.name.startsWith("@") ? p.name.split("/")[0]! : p.name.replace(/-.*/, "");
  const guess = families[family] ?? extra[p.name];
  return { ...p, license: guess ? `${guess} (assumed from the family)` : "not found" };
}).sort((a, b) => a.name.localeCompare(b.name) || a.version.localeCompare(b.version));
const out = join(root, "apps", "server", "src", "parts.json");
writeFileSync(out, JSON.stringify(filled, null, 2) + "\n");
const missing = filled.filter((p) => p.license === "not found");
console.log(`${filled.length} parts written to ${out}${missing.length ? `; no licence for ${missing.map((p) => p.name).join(", ")}` : ""}`);
