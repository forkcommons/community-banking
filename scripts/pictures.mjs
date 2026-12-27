// Takes the website's pictures again from a running copy with practice data (pnpm practice, pnpm start).
// The two tools are not part of the program. Put them in any empty folder first:
//   mkdir /tmp/pics && npm i --prefix /tmp/pics puppeteer-core sharp
//   PICTURE_DEPS=/tmp/pics CHROME=/usr/bin/chromium node scripts/pictures.mjs
// CB_URL is the running program (default http://127.0.0.1:4170). The pictures go to website/assets.
// Each staff picture starts below the FDIC sign: a public page must not show a made-up bank as insured.
import { createRequire } from "node:module";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const require = createRequire(join(process.env.PICTURE_DEPS ?? root, "package.json"));
const puppeteer = require("puppeteer-core"), sharp = require("sharp");
const OUT = join(root, "website", "assets"), BASE = process.env.CB_URL ?? "http://127.0.0.1:4170";
const chrome = process.env.CHROME ?? (process.platform === "win32" ? "C:/Program Files/Google/Chrome/Application/chrome.exe" : "/usr/bin/chromium");
const browser = await puppeteer.launch({ executablePath: chrome, headless: true, args: ["--hide-scrollbars"] });
const wait = (ms) => new Promise((done) => setTimeout(done, ms));
const press = async (page, text) => { await page.evaluate((t) => [...document.querySelectorAll("button")].find((b) => b.innerText.includes(t))?.click(), text); await wait(1800); };

async function one(name, role, hash, from, height, { width = 1160, act, pad = 14 } = {}) {
  const context = await browser.createBrowserContext(), page = await context.newPage();
  await page.setViewport({ width, height: 900, deviceScaleFactor: 2 });
  await page.emulateMediaFeatures([{ name: "prefers-color-scheme", value: "light" }]);
  await page.goto(`${BASE}/#/`);
  if (role) await page.evaluate((r) => fetch("/api/bank/demo", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ role: r }) }), role);
  await page.goto(`${BASE}/?x=1#${hash}`);
  await page.waitForFunction(() => !/Loading…/.test(document.querySelector("main")?.innerText || "Loading…"), { timeout: 20000 });
  await wait(600);
  if (act) await act(page);
  const at = await page.evaluate((s) => { const a = document.querySelector(s).getBoundingClientRect(), m = document.querySelector("main").getBoundingClientRect(); return { y: a.top + scrollY, x: m.left, w: m.width, h: document.documentElement.scrollHeight }; }, from);
  const shot = await page.screenshot({ clip: { x: at.x + pad, y: at.y - 14, width: at.w - 2 * pad, height: Math.min(height, at.h - at.y) }, captureBeyondViewport: true });
  await sharp(shot).webp({ quality: 84 }).toFile(join(OUT, `${name}.webp`));
  console.log(name);
  await context.close();
}

await Promise.all([
  one("today", "manager", "/bank/today", "main .tiles", 620),
  one("window", "teller", "/bank/window", "main .tiles", 620),
  one("second-person", "manager", "/bank/approvals", "main .explain ~ *", 620),
  one("loan", "lender", "/bank/loans/L-0004", "main .tiles", 700),
  one("close", "manager", "/bank/close", "main .explain ~ *", 620),
  one("books", "manager", "/bank/books", "main .cols", 560),
]);
// One after the other: the program remembers each person's language.
const phone = { width: 390, pad: 0 };
await one("phone-es", null, "/bank/my", "main nav", 640, { ...phone, act: async (p) => { await press(p, "Enter as a person"); await press(p, "Español"); await press(p, "Pagar"); } });
await one("phone", null, "/bank/my", "main nav", 640, { ...phone, act: async (p) => { await press(p, "Enter as a person"); await press(p, "English"); } });

// The picture that shows when somebody shares a link to the website.
const card = await browser.newPage();
await card.setViewport({ width: 1200, height: 630 });
await card.setContent(`<body style="margin:0;width:1200px;height:630px;background:#f4f6f5 repeating-linear-gradient(to bottom,transparent 0 41px,#dde3e1 41px 42px);font-family:'Segoe UI',system-ui,sans-serif;color:#17211e;display:flex;flex-direction:column;justify-content:center;padding:0 90px;box-sizing:border-box"><div style="font-size:28px;font-weight:600;color:#0b5d4e">Community Banking · open source · version ${require(join(root, "package.json")).version}</div><h1 style="font-size:82px;line-height:1.1;margin:28px 0;letter-spacing:-1.5px">Own the program that<br><span style="border-bottom:10px double #0b5d4e">runs your bank</span>.</h1><div style="font-size:30px;color:#56635f">For community banks, credit unions and nonprofit-owned banks</div></body>`);
await card.screenshot({ path: join(OUT, "og.png") });
await browser.close();
