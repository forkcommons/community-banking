// Builds one HTML file that works with no internet.
import { build } from "esbuild";
import { mkdir, readFile, writeFile } from "node:fs/promises";
const out = await build({ entryPoints: ["src/ui.ts"], bundle: true, minify: true, write: false, target: "es2022", format: "iife", charset: "utf8" });
const js = out.outputFiles[0]!.text.replaceAll("</script", "<\\/script");
const css = await readFile("src/style.css", "utf8"), html = await readFile("src/index.html", "utf8");
const { version } = JSON.parse(await readFile("package.json", "utf8")) as { version: string };
await mkdir("dist", { recursive: true });
await writeFile("dist/index.html", html.replace("/*CSS*/", () => css).replace("/*JS*/", () => js).replace("/*VERSION*/", () => version));
console.log("dist/index.html");
