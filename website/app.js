// The phone menu, the copy button, and the little ledger. No tracking, no outside calls.
document.documentElement.classList.add("js");

const menu = document.querySelector(".menu");
const nav = document.getElementById("nav");
const setMenu = (open) => { nav.classList.toggle("open", open); menu.setAttribute("aria-expanded", String(open)); };
menu.addEventListener("click", () => setMenu(menu.getAttribute("aria-expanded") !== "true"));
nav.addEventListener("click", (e) => { if (e.target.closest("a")) setMenu(false); });
document.addEventListener("keydown", (e) => { if (e.key === "Escape" && nav.classList.contains("open")) { setMenu(false); menu.focus(); } });

for (const button of document.querySelectorAll("[data-copy]")) {
  button.addEventListener("click", async () => {
    try {
      await navigator.clipboard.writeText(document.getElementById(button.dataset.copy).textContent);
      button.textContent = "Copied";
    } catch {
      button.textContent = "Select the text and copy it";
    }
    setTimeout(() => { button.textContent = "Copy"; }, 2500);
  });
}

const out = document.getElementById("out");
const into = document.getElementById("in");
const verdict = document.getElementById("verdict");
const rows = document.getElementById("rows");
let number = 0;

/** Whole cents, or null when the text is not an amount. */
const cents = (text) => {
  const t = text.trim().replaceAll(",", "");
  return /^\d{1,9}(\.\d{1,2})?$/.test(t) ? Math.round(Number(t) * 100) : null;
};
const money = (c) => (c < 0 ? "−" : "") + "$" + (Math.abs(c) / 100).toLocaleString("en-US", { minimumFractionDigits: 2 });
const say = (text, kind) => { verdict.textContent = text; verdict.className = "verdict " + kind; };

document.getElementById("entry").addEventListener("submit", (e) => {
  e.preventDefault();
  const a = cents(out.value);
  const b = cents(into.value);
  if (a === null || b === null) return say("Refused. Write each amount like 125.00.", "no");
  if (a === 0 || b === 0) return say("Refused. A line cannot be zero.", "no");
  if (a !== b) return say(`Refused. The two lines add up to ${money(b - a)}, not $0.00. Nothing was written.`, "no");
  number += 1;
  const row = rows.insertRow();
  for (const text of [String(number), money(-a), money(b), money(b - a)]) row.insertCell().textContent = text;
  if (rows.rows.length > 4) rows.deleteRow(0);
  say("Written. Both lines match, so the money moved.", "ok");
});

document.getElementById("cheat").addEventListener("click", () => {
  const a = cents(out.value) || 12500;
  out.value = (a / 100).toFixed(2);
  into.value = ((a + 10000) / 100).toFixed(2);
  document.getElementById("entry").requestSubmit();
});
