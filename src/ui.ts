import { audit, ASSETS, balance, COA, COSTS, INCOME, LENDERS, MONTHS, PARTNERS, SHARED, totals, YEAR, build } from "./model.ts";
import type { Institution, Kind, Loan } from "./model.ts";
import { CONFIGS } from "./institutions.ts";
import { checks, REPORTS, REPORT_NOTE } from "./rules.ts";
import type { Law } from "./rules.ts";
import { csv, estimate, FILES, startMoney, TAX, tenYears } from "./tools.ts";
import { DETAIL, explain, IDEA, PAGES, PROBLEM, WHO } from "./guide.ts";
import type { Page } from "./guide.ts";
import peers from "../data/peers.json" with { type: "json" };

const KINDS: Kind[] = ["bank", "cu", "npo", "city"];
const KIND_LABEL: Record<Kind, string> = { bank: "Community bank", cu: "Credit union", npo: "Nonprofit-owned bank", city: "Extra: city bank" };

const made = new Map<Kind, Institution>();
const inst = (k: Kind): Institution => {
  let i = made.get(k);
  if (!i) { i = build(CONFIGS[k]); made.set(k, i); }
  return i;
};

const state = { kind: "bank" as Kind, page: "start" as Page, open: "", find: "", law: "today" as Law, cost: 0, loss: 0, rate: 0, grow: 3, costGrow: 3, bad: 0, hard: false };

const esc = (s: string): string => s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c] as string);
const full = (c: number): string => (c < 0 ? "−" : "") + "$" + Math.abs(c / 100).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const short = (c: number): string => {
  const d = Math.abs(c) / 100, s = c < 0 ? "−" : "";
  return s + (d >= 999_500 ? `$${(d / 1e6).toFixed(d >= 99_950_000 ? 0 : d >= 9_995_000 ? 1 : 2)} million` : `$${Math.round(d).toLocaleString("en-US")}`);
};
const pct = (x: number, n = 1): string => `${(x * 100).toFixed(n)}%`;
const tile = (label: string, value: string, note = ""): string => `<div class="tile"><span>${label}</span><strong>${value}</strong>${note ? `<small>${note}</small>` : ""}</div>`;
const table = (heads: string[], rows: string[], cls = ""): string => `<div class="scroll"><table class="${cls}"><thead><tr>${heads.map((h) => `<th${h.startsWith(">") ? ' class="n"' : ""}>${h.replace(/^>/, "")}</th>`).join("")}</tr></thead><tbody>${rows.join("")}</tbody></table></div>`;
const ICON = { pass: "✓", watch: "!", fail: "✕" } as const;

const monthChart = (i: Institution): string => barChart(MONTHS.map((_, m) => totals(i, m).result - (m ? totals(i, m - 1).result : 0)), MONTHS, MONTHS.map((n) => `${n} ${YEAR}`), "Result for each month");
/** One bar for each month or year. Up is earned, down is lost. */
function barChart(res: number[], names: string[], tips: string[], label: string): string {
  const max = Math.max(...res.map(Math.abs), 1), W = 16 + res.length * 52, H = 200, mid = Math.min(...res) >= 0 ? 170 : Math.max(...res) <= 0 ? 12 : 92, room = mid === 92 ? 56 : 135;
  const peak = res.reduce((best, v, m) => Math.abs(v) > Math.abs(res[best] as number) ? m : best, 0);
  const bars = res.map((v, m) => {
    const x = 14 + m * 52, h = Math.max(2, (Math.abs(v) / max) * room), y = v >= 0 ? mid - h : mid, r = Math.min(4, h);
    const d = v >= 0 ? `M${x} ${mid}V${y + r}q0 ${-r} ${r} ${-r}h${24 - 2 * r}q${r} 0 ${r} ${r}V${mid}Z` : `M${x} ${mid}V${mid + h - r}q0 ${r} ${r} ${r}h${24 - 2 * r}q${r} 0 ${r} ${-r}V${mid}Z`;
    return `<g class="hit" data-tip="${tips[m]}: ${v >= 0 ? "earned" : "lost"} ${full(Math.abs(v))}" tabindex="0"><rect x="${x - 14}" y="0" width="52" height="${H}" fill="transparent"/><path d="${d}" class="${v >= 0 ? "pos" : "neg"}"/><text x="${x + 12}" y="${H - 4}" text-anchor="middle">${names[m]}</text>${m === peak ? `<text class="cap" x="${m === 0 ? x : m === res.length - 1 ? x + 24 : x + 12}" y="${v >= 0 ? mid - h - 6 : mid + h + 14}" text-anchor="${m === 0 ? "start" : m === res.length - 1 ? "end" : "middle"}">${short(v)}</text>` : ""}</g>`;
  }).join("");
  return `<svg viewBox="0 0 ${W} ${H}" role="img" aria-label="${label}"><line x1="0" x2="${W}" y1="${mid}" y2="${mid}" class="axis"/>${bars}</svg>`;
}

const stop = (p: Page): number => PAGES.findIndex((x) => x.id === p);
function start(): string {
  return `<h1>Small banks need software that they can walk away from</h1>
  <p class="lead">This is a mock-up of that software: a model that you can click. It is for community banks, credit unions and banks owned by a nonprofit. The banks, people and money in it are made up.</p>
  <p><button class="go" data-kind="bank">Take the tour</button></p>
  <h2>The problem</h2><p>Every bank needs a main computer program. It records each deposit, loan and payment. Bankers call it the “core”. A bank cannot run without it. Most small banks get theirs from one of a few big companies.</p>
  <div class="cards three">${PROBLEM.map((x) => `<section><strong class="big">${x.big}</strong><p>${x.text}</p><p class="note"><a href="${x.url}" target="_blank" rel="noopener">${x.source}</a></p></section>`).join("")}</div>
  <h2>The idea</h2><p>Build software that no single company controls. The plan is to make it open source. That means that anyone can use it, check it and improve it.</p>
  <div class="cards">${IDEA.map(([a, b]) => `<section><h3>${a}</h3><p>${b}</p></section>`).join("")}</div>
  <h2>Who it is for</h2><p>All of these take deposits and make loans. The big difference is who owns them. Choose one to look inside.</p>
  <div class="cards">${KINDS.map((k) => `<section class="who ${k}"><h3>${KIND_LABEL[k]}</h3><dl><div><dt>Who owns it</dt><dd>${WHO[k].owner}</dd></div><div><dt>Where the profit goes</dt><dd>${WHO[k].profit}</dd></div></dl><p>${WHO[k].note}</p><button class="link" data-kind="${k}">Look inside ${esc(CONFIGS[k].name)}</button></section>`).join("")}</div>
  <h2>The tour</h2><p>There are ${PAGES.length - 1} short stops. Each one answers one question. Each page tells you what you see, why it matters and what to try.</p>
  <ol class="tour">${PAGES.slice(1).map((x) => `<li><button class="link" data-go="${x.id}">${x.name}</button><span>${x.asks}</span></li>`).join("")}</ol>
  <h2>What is real here, and what is not</h2><div class="cards"><section><h3>Real</h3><p>The legal limits, with links to the law. The cost of real banks and credit unions on the “What if” page. The facts about the problem on this page.</p></section><section><h3>Made up</h3><p>The city of Vista Verde, its three banks and its credit union, and every person, account and loan. The finished software does not exist yet. This mock-up holds no real money and connects to no bank.</p></section></div>
  <p class="next"><button class="go" data-kind="bank">Start the tour with a community bank</button></p>`;
}
/** Goes under the heading of each page, so that a new visitor knows what the page is. */
function explainer(p: Exclude<Page, "start">, k: Kind): string {
  if (state.open) return `<aside class="explain one" aria-label="About this page"><p>${DETAIL[p] ?? ""}</p></aside>`;
  const e = explain(p, k);
  return `<aside class="explain" aria-label="About this page"><p class="step">Stop ${stop(p)} of ${PAGES.length - 1}: ${PAGES[stop(p)]!.asks}</p><div><h2>What you see</h2><p>${e.what}</p></div><div><h2>Why it matters</h2><p>${e.why}</p></div><div><h2>Try this</h2><p>${e.go}</p></div><details><summary>Words on this page</summary><dl>${e.words.map(([w, m]) => `<div><dt>${w}</dt><dd>${m}</dd></div>`).join("")}</dl></details></aside>`;
}
function nextStop(p: Page): string {
  const n = PAGES[stop(p) + 1];
  return `<p class="next">${n ? `<button class="go" data-go="${n.id}">Next: ${n.name}</button><span>${n.asks}</span>` : `<button class="go" data-go="start">Back to the start</button><span>That is the end of the tour. You can also choose another kind at the top and look again.</span>`}</p>`;
}

function today(i: Institution): string {
  const t = totals(i), c = i.cfg, rules = checks(i, "today"), notOk = rules.filter((r) => r.status !== "pass"), books = audit(i);
  const lateLoans = i.loans.filter((l) => l.daysLate > 0 && (l.balances[11] as number) > 0);
  return `<h1>${esc(c.name)}</h1><p class="lead">${esc(c.what)}</p>
  <div class="tiles">${tile("Everything it owns", short(t.assets))}${tile("Deposits it holds", short(t.deposits))}${tile("Loans", short(t.loans))}${tile(`Result for ${YEAR}`, `${t.result >= 0 ? "+" : ""}${short(t.result)}`, `${t.result >= 0 ? "It earned money" : "It lost money"}${TAX[c.kind] ? ", before tax on profit" : ""}`)}</div>
  <div class="cols"><section><h2>Needs a person</h2><ul class="todo">
    <li><b class="${books.length ? "fail" : "pass"}">${books.length ? ICON.fail : ICON.pass}</b><div>${books.length ? esc(books[0] as string) : "The books match. Every account and loan adds up to the totals."}<button data-go="books">See the books</button></div></li>
    ${notOk.map((r) => `<li><b class="${r.status}">${ICON[r.status]}</b><div>${esc(r.name)}: ${esc(r.now)}<button data-go="rules">See the rule</button></div></li>`).join("")}
    ${lateLoans.length ? `<li><b class="watch">!</b><div>${lateLoans.length} loan${lateLoans.length > 1 ? "s have" : " has"} a late payment.<button data-go="loans" data-find="late">See the loans</button></div></li>` : `<li><b class="pass">${ICON.pass}</b><div>No loan has a late payment.</div></li>`}
  </ul></section><section><h2>Earned or lost each month</h2>${monthChart(i)}<details><summary>See these numbers as a table</summary>${table(["Month", ">Result"], MONTHS.map((n, m) => `<tr><td>${n} ${YEAR}</td><td class="n">${full(totals(i, m).result - (m ? totals(i, m - 1).result : 0))}</td></tr>`), "bk")}</details></section></div>`;
}

const hit = (s: string): boolean => s.toLowerCase().includes(state.find.trim().toLowerCase());
const search = (label: string): string => `<label class="find">${label}<input type="search" id="find" value="${esc(state.find)}" autocomplete="off"></label>`;
const more = (shown: number, all: number): string => `<p class="note">Showing ${shown.toLocaleString("en-US")} of ${all.toLocaleString("en-US")}.</p>`;

function people(i: Institution): string {
  const p = i.cfg.people;
  if (state.open) {
    const a = i.accounts.find((x) => x.id === state.open);
    if (a) {
      let bal = a.opening;
      const rows = MONTHS.map((m, k) => { const ch = a.changes[k] as number, int = a.interest[k] as number; bal += ch + int; return `<tr><td>${m} ${YEAR}</td><td class="n">${full(ch)}</td><td class="n">${full(int)}</td><td class="n">${full(bal)}</td></tr>`; });
      return `<button class="back" data-open="">Back to all accounts</button><h1>${esc(a.holder)}</h1><p class="lead">${esc(a.type)}, account ${a.id}. Balance ${full(a.balance)}.</p>${table(["Month", ">Money in, less money out", ">Interest paid", ">Balance"], rows)}<p class="note">It began the year with ${full(a.opening)}.</p>`;
    }
  }
  const list = i.accounts.filter((a) => hit(`${a.holder} ${a.id} ${a.type}`)), view = list.slice(0, 40);
  return `<h1>Accounts</h1><p class="lead">${i.cfg.kind === "city" ? "The city is the only customer. Each city fund has its own account." : `${i.accounts.length.toLocaleString("en-US")} accounts belong to its ${p.many}.`}</p>${search("Find a name or account number")}
  ${table(["Account", p.one, "Type", ">Balance"], view.map((a) => `<tr><td><button class="link" data-open="${a.id}">${a.id}</button></td><td>${esc(a.holder)}</td><td>${esc(a.type)}</td><td class="n">${full(a.balance)}</td></tr>`))}${more(view.length, list.length)}`;
}

const color = (who: string): string => `s${LENDERS.findIndex((k) => PARTNERS[k] === who) + 1}`;
function shareBar(l: Loan): string {
  const tot = (l.shares ?? []).reduce((t, s) => t + s.cents, 0);
  return `<div class="sharebar" role="img" aria-label="${(l.shares ?? []).map((s) => `${s.who} ${pct(s.cents / tot, 0)}`).join(", ")}">${(l.shares ?? []).map((s, k) => `<i class="${color(s.who)} hit" style="flex:${s.cents}" data-tip="${esc(s.who)}: ${full(s.cents)}" tabindex="0"></i>`).join("")}</div>
  <ul class="legend">${(l.shares ?? []).map((s, k) => `<li><i class="${color(s.who)}"></i>${esc(s.who)}<b>${short(s.cents)}, ${pct(s.cents / tot, 0)}</b></li>`).join("")}</ul>`;
}

function loansPage(i: Institution): string {
  const l = state.open ? i.loans.find((x) => x.id === state.open) : undefined;
  if (l) {
    const rows = MONTHS.map((m, k) => `<tr><td>${m} ${YEAR}</td><td class="n">${full(l.payments[k] as number)}</td><td class="n">${full(l.interest[k] as number)}</td><td class="n">${full(l.balances[k] as number)}</td></tr>`);
    return `<button class="back" data-open="">Back to all loans</button><h1>${esc(l.borrower)}</h1><p class="lead">${esc(l.type)} loan, ${pct(l.rate, 2)} interest, ${l.months / 12} years. ${l.daysLate ? `The payment is ${l.daysLate} days late.` : "Payments are on time."}</p>
    ${l.shares ? `<section><h2>Who holds this loan</h2>${shareBar(l)}<p class="note">These amounts are from January 1, ${YEAR}. ${esc(l.lead ?? "")} deals with the borrower. Each lender gets its part of every payment.</p></section>` : ""}
    <h2>Payments on our part</h2>${table(["Month", ">Paid off", ">Interest", ">Still owed"], rows)}`;
  }
  const live = i.loans.filter((x) => (x.balances[11] as number) > 0);
  const list = live.filter((x) => state.find.trim().toLowerCase() === "late" ? x.daysLate > 0 : hit(`${x.borrower} ${x.id} ${x.type}`)), view = list.slice(0, 40);
  const shared = live.filter((x) => x.shares);
  return `<h1>Loans</h1><p class="lead">${live.length} loans, ${short(totals(i).loans)} still owed.</p>
  <h2>Loans shared with other lenders</h2><p>One lender is too small for a big project. Together they can do it. The law calls this a participation loan. These amounts are from January 1, ${YEAR}.</p>
  <div class="shared">${shared.map((x) => `<section><h3><button class="link" data-open="${x.id}">${esc(x.borrower)}</button></h3><p>${esc(x.type)}, ${short(SHARED.filter((s) => s.id === x.id).reduce((t, s) => t + (s.bank + s.npo + s.cu + s.city) * 100, 0))} in all</p>${shareBar(x)}</section>`).join("")}</div>
  <h2>All loans</h2>${search("Find a borrower, type, or type “late”")}
  ${table(["Loan", "Borrower", "Type", ">Rate", ">Still owed", "Payments"], view.map((x) => `<tr><td><button class="link" data-open="${x.id}">${x.id}</button></td><td>${esc(x.borrower)}</td><td>${esc(x.type)}</td><td class="n">${pct(x.rate, 2)}</td><td class="n">${full(x.balances[11] as number)}</td><td>${x.daysLate ? `<span class="tag watch">! ${x.daysLate} days late</span>` : "On time"}</td></tr>`))}${more(view.length, list.length)}`;
}

function books(i: Institution): string {
  if (state.open) {
    const a = state.open, rows = i.journal.flatMap((e) => e.lines.filter((l) => l.account === a).map((l) => ({ e, c: l.cents })));
    const flip = ASSETS.includes(a) || COSTS.includes(a) ? 1 : -1;
    let run = 0;
    return `<button class="back" data-open="">Back to the books</button><h1>${COA[a] ?? ""}</h1><p class="lead">Every entry that makes up ${full(flip * balance(i, a))}.</p>
    ${table(["Entry", "Month", "What happened", ">Change", ">Total"], rows.map(({ e, c }) => { run += c * flip; return `<tr><td>${e.id}</td><td>${e.month < 0 ? "Start" : MONTHS[e.month]}</td><td>${esc(e.what)}</td><td class="n">${full(c * flip)}</td><td class="n">${full(run)}</td></tr>`; }))}`;
  }
  const t = totals(i), row = (a: string, sign: number): string => `<tr><td><button class="link" data-open="${a}">${COA[a]}</button></td><td class="n">${full(sign * balance(i, a))}</td></tr>`;
  const line = (name: string, v: number): string => `<tr class="sum"><td>${name}</td><td class="n">${full(v)}</td></tr>`;
  const nz = (a: string): boolean => balance(i, a) !== 0;
  return `<h1>The books</h1><p class="lead">December 31, ${YEAR}. Choose a line to see each entry behind it.</p><div class="cols">
  <section><h2>What it owns</h2>${table(["", ">Amount"], [...ASSETS.filter(nz).map((a) => row(a, 1)), line("Total", t.assets)], "bk")}
  <h2>What it owes, and what is left</h2>${table(["", ">Amount"], [row("deposits", -1), row("capital", -1), `<tr><td>Result for ${YEAR}</td><td class="n">${full(t.result)}</td></tr>`, line("Total", t.deposits + t.ownersMoney)], "bk")}</section>
  <section><h2>Money it earned</h2>${table(["", ">Amount"], [...INCOME.filter(nz).map((a) => row(a, -1)), line("Total", t.income)], "bk")}
  <h2>Money it spent</h2>${table(["", ">Amount"], [...COSTS.map((a) => row(a, 1)), line("Total", t.costs), line(t.result >= 0 ? "Earned" : "Lost", t.result)], "bk")}</section></div>`;
}

function rulesPage(i: Institution): string {
  const list = checks(i, state.law);
  return `<h1>Rule checks</h1><p class="lead">The software works out each number from the books and compares it with the legal limit.</p>
  ${i.cfg.kind === "city" ? `<div class="law"><span>Show the bank under</span><div class="seg">${(["today", "bill"] as Law[]).map((l) => `<button data-law="${l}" aria-pressed="${state.law === l}">${l === "today" ? "The law today" : "The 2023 draft bill"}</button>`).join("")}</div>${state.law === "bill" ? "<p>This bill was never law. Supporters wrote it. City money would have less protection than it has today.</p>" : ""}</div>` : ""}
  <div class="rules">${list.map((r) => `<section><b class="${r.status}">${ICON[r.status]} ${r.status === "pass" ? "OK" : r.status === "watch" ? "Look at this" : "Limit broken"}</b><h2>${esc(r.name)}</h2><p>${esc(r.plain)}</p><dl><div><dt>Now</dt><dd>${esc(r.now)}</dd></div><div><dt>Limit</dt><dd>${esc(r.limit)}</dd></div></dl><p class="note"><a href="${r.url}" target="_blank" rel="noopener">${esc(r.cite)}</a></p></section>`).join("")}</div>`;
}

function strip(k: Kind, cost: number): string {
  const set = peers[k], max = set.scaleMax, W = 640, x = (v: number): number => 20 + (Math.min(v, max) / max) * (W - 40);
  return `<svg viewBox="0 0 ${W} 96" role="img" aria-label="Running cost of real institutions compared with this one"><line x1="20" x2="${W - 20}" y1="62" y2="62" class="axis"/>
  ${set.points.filter((p) => p.cost <= max).map((p) => `<circle cx="${x(p.cost)}" cy="62" r="5" class="peer hit" data-tip="${esc(p.name)}: ${short(p.cost * 100)} a year"/>`).join("")}
  <line x1="${x(cost)}" x2="${x(cost)}" y1="24" y2="70" class="us"/><text x="${Math.max(60, Math.min(W - 60, x(cost)))}" y="16" text-anchor="middle" class="uslabel">This one: ${short(cost * 100)}</text>
  ${[0, max / 2, max].map((v) => `<text x="${x(v)}" y="90" text-anchor="${v === 0 ? "start" : v === max ? "end" : "middle"}">${v ? `$${v / 1e6}M` : "$0"}</text>`).join("")}</svg>`;
}

function whatIf(i: Institution): string {
  const k = i.cfg.kind, e = estimate(i, state.cost, state.loss, state.rate);
  const slider = (id: string, label: string, v: number, min: number, max: number, step: number, out: string): string => `<label class="slide"><span>${label}<output>${out}</output></span><input type="range" id="${id}" min="${min}" max="${max}" step="${step}" value="${v}"></label>`;
  return `<h1>What if</h1><p class="lead">Move a slider. See what the year would have looked like.</p><div class="cols"><section>
  ${slider("cost", "Running cost for the year", state.cost, 500_000, peers[k].scaleMax, 50_000, short(state.cost * 100))}
  ${slider("loss", "Loans that are never paid back", state.loss, 0, 10, 0.1, `${state.loss.toFixed(1)}%`)}
  ${slider("rate", "Interest paid on deposits", state.rate, 0, 5, 0.05, `${state.rate.toFixed(2)}%`)}
  <button class="reset" data-reset="1">Put them back</button></section>
  <section data-live><div class="tiles two">${tile("Result for the year", `${e.result >= 0 ? "+" : ""}${short(e.result)}`, e.result >= 0 ? "It earns money" : "It loses money")}${tile("Owners' money left", short(e.left), `${pct(e.ratio)} of what it owns`)}</div><p>${e.result < 0 ? e.years < 1 ? "The owners' money would be gone in less than one year." : `At this rate, the owners' money would last about ${Math.floor(e.years)} year${Math.floor(e.years) === 1 ? "" : "s"}.` : "It can add this to the owners' money."}${TAX[k] && e.result > 0 ? " This is before tax on profit. The tax makes both numbers smaller." : ""}</p></section></div>
  <section data-live><h2>${esc(peers[k].title)}</h2>${strip(k, state.cost)}<p class="note">${esc(peers[k].note)} <a href="${peers[k].url}" target="_blank" rel="noopener">${esc(peers[k].source)}</a></p>
  <details><summary>See these numbers as a table</summary>${table(["Name", ">Running cost", ">Total owned"], peers[k].points.map((p) => `<tr><td>${esc(p.name)}</td><td class="n">${full(p.cost * 100)}</td><td class="n">${p.assets ? short(p.assets * 100) : ""}</td></tr>`))}</details></section>`;
}

function tenPage(i: Institution): string {
  const k = i.cfg.kind, y = tenYears(i, state.grow, state.costGrow, state.bad, state.hard), end = y[y.length - 1]!, gone = end.left <= 0;
  const sum = y.reduce((t, x) => t + x.result, 0), low = y.reduce((a, b) => (b.ratio < a.ratio ? b : a)), line = k === "cu" ? 0.07 : 0.08, lost = y.filter((x) => x.result < 0).length;
  const slider = (id: string, label: string, v: number, min: number, max: number): string => `<label class="slide"><span>${label}<output>${v.toFixed(1)}%</output></span><input type="range" id="${id}" min="${min}" max="${max}" step="0.1" value="${v}"></label>`;
  return `<h1>Ten years</h1><p class="lead">What happens if the next ten years look like ${YEAR}? This is simple math, not a forecast.</p>
  <div class="tiles" data-live>${tile(gone ? "Until the money is gone" : "Ten years together", `${sum >= 0 ? "+" : ""}${short(sum)}`, TAX[k] ? "After tax on profit" : k === "cu" ? "A credit union pays no tax on profit" : "No tax counted. The law is not settled.")}${tile("Years with a loss", `${lost} of ${y.length}`)}${tile("Owners' money at the end", gone ? "None left" : short(end.left), gone ? `Gone in year ${y.length}` : `It starts at ${short(startMoney(i))}${TAX[k] ? `, after tax for ${YEAR}` : ""}`)}${tile("Lowest safety level", gone ? "0%" : pct(low.ratio), low.ratio >= line ? `Above the ${pct(line, 0)} safety line` : `Below the ${pct(line, 0)} safety line`)}</div>
  <div class="cols"><section>${slider("grow", "Deposits grow each year by", state.grow, 0, 10)}${slider("costGrow", "Running costs grow each year by", state.costGrow, 0, 10)}${slider("bad", "Loans that are never paid back each year", state.bad, 0, 5)}
  <label class="check"><input type="checkbox" id="hard"${state.hard ? " checked" : ""}> Add a hard time in years 4 to 6. Bad loans are then at least 1.28% a year.</label><button class="reset" data-reset="1">Put them back</button></section>
  <section data-live><h2>Earned or lost each year</h2>${barChart(y.map((x) => x.result), y.map((_, n) => String(n + 1)), y.map((_, n) => `Year ${n + 1}`), "Result for each year")}</section></div>
  <section data-live><h2>Year by year</h2>${table(["Year", ">Tax on profit", ">Earned or lost", ">Owners' money", ">Safety level"], y.map((x, n) => `<tr><td>${n + 1}</td><td class="n">${full(x.tax)}</td><td class="n">${full(x.result)}</td><td class="n">${full(x.left)}</td><td class="n">${pct(x.ratio)}</td></tr>`))}<p class="note">Safety level is the owners' money as a part of everything it owns. Interest rates stay the same. All profit stays inside, so the owners take nothing out. ${TAX[k] ? "Tax uses the top rates: 21% federal and 8.4% Colorado, the state's top rate from 2027. Together they make 27.6%." : ""}</p></section>`;
}

function reports(i: Institution): string {
  const t = totals(i);
  return `<h1>Reports</h1><p class="lead">The software fills these from the books. A person checks and sends them.</p>
  ${table(["Report", "Who gets it", "When", "State"], REPORTS[i.cfg.kind].map((r) => `<tr><td><b>${esc(r.name)}</b><br><small>${esc(r.what)}</small></td><td>${esc(r.to)}</td><td>${esc(r.when)}</td><td>${esc(r.state)}</td></tr>`))}
  <h2>Draft: first lines of the ${esc(REPORTS[i.cfg.kind][0]!.name)}</h2>${table(["Line", ">Thousands of dollars"], [["Cash", t.cash], ["Bonds", t.safe + t.muni], ["Loans, before money set aside", t.loans], ["Set aside for bad loans", balance(i, "allow")], ["Total owned", t.assets], ["Deposits", t.deposits], ["Owners' money", t.ownersMoney]].map(([n, v]) => `<tr><td>${n}</td><td class="n">${Math.round((v as number) / 100_000).toLocaleString("en-US")}</td></tr>`), "bk")}<p class="note">${esc(REPORT_NOTE)}</p>`;
}

function leave(i: Institution): string {
  return `<h1>Take your data</h1><p class="lead">The institution owns its records. It can take all of them, at any time, for free.</p>
  <p>Each file opens in any spreadsheet. “Must add up to” gives the right total, so the next system can check that nothing is missing.</p>
  ${table(["File", "What is in it", ">Rows", ">Must add up to", ""], FILES.map((f) => { const d = f.rows(i); return `<tr><td>${f.id}.csv</td><td>${esc(f.what)}</td><td class="n">${(d.length - 1).toLocaleString("en-US")}</td><td class="n">${full(f.total(i))}</td><td><button data-file="${f.id}">Save the file</button></td></tr>`; }))}`;
}

const VIEW: Record<Page, (i: Institution) => string> = { start, today, people, loans: loansPage, books, rules: rulesPage, whatif: whatIf, ten: tenPage, reports, leave };

function resetWhatIf(): void {
  const t = totals(inst(state.kind));
  state.cost = t.running / 100; state.loss = (t.loss / t.loans) * 100; state.rate = CONFIGS[state.kind].depositRate * 100;
  state.grow = 3; state.costGrow = 3; state.bad = state.loss; state.hard = false;
}
function draw(focus = false): void {
  const i = inst(state.kind);
  document.querySelector("#kinds")!.innerHTML = KINDS.map((k) => `<button data-kind="${k}" aria-pressed="${k === state.kind}">${KIND_LABEL[k]}</button>`).join("");
  document.querySelector("#nav")!.innerHTML = PAGES.map((x) => `<button data-go="${x.id}"${x.id === state.page ? ' aria-current="page"' : ""}>${x.name}</button>`).join("");
  const main = document.querySelector<HTMLElement>("main")!;
  document.querySelector<HTMLElement>("#pick")!.hidden = state.page === "start"; // The start page has its own cards for this.
  const words = !focus && main.querySelector<HTMLDetailsElement>(".explain details")?.open; // Typing in a search box must not close it.
  main.innerHTML = VIEW[state.page](i);
  if (state.page !== "start") {
    // After the first line under the heading.
    main.querySelector("h1")!.nextElementSibling!.insertAdjacentHTML("afterend", explainer(state.page, state.kind));
    if (words) main.querySelector<HTMLDetailsElement>(".explain details")!.open = true;
    if (!state.open) main.insertAdjacentHTML("beforeend", nextStop(state.page));
  }
  document.title = state.page === "start" ? "Community banking mock-up" : `${PAGES[stop(state.page)]!.name} - ${KIND_LABEL[state.kind]} mock-up`;
  if (focus) { window.scrollTo(0, 0); main.focus({ preventScroll: true }); }
}

document.addEventListener("click", (ev) => {
  const b = (ev.target as Element).closest<HTMLElement>("button");
  if (!b) return;
  const d = b.dataset;
  if (d["kind"]) { state.kind = d["kind"] as Kind; if (state.page === "start") state.page = "today"; state.open = ""; state.law = "today"; state.find = ""; resetWhatIf(); draw(true); }
  else if (d["go"]) { state.page = d["go"] as Page; state.open = ""; state.law = "today"; state.find = d["find"] ?? ""; draw(true); }
  else if (d["open"] !== undefined) { state.open = d["open"]; draw(true); }
  else if (d["law"]) { state.law = d["law"] as Law; draw(); document.querySelector<HTMLElement>(`[data-law="${state.law}"]`)?.focus(); }
  else if (d["reset"]) { resetWhatIf(); draw(); }
  else if (d["file"]) {
    const f = FILES.find((x) => x.id === d["file"])!, a = document.createElement("a");
    a.href = URL.createObjectURL(new Blob([csv(f.rows(inst(state.kind)))], { type: "text/csv" }));
    a.download = `made-up-${state.kind}-${f.id}.csv`; a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 5000);
  }
});
document.addEventListener("input", (ev) => {
  const el = ev.target as HTMLInputElement;
  if (el.id === "find") state.find = el.value;
  else if (el.id === "hard") state.hard = el.checked;
  else if (el.id === "cost" || el.id === "loss" || el.id === "rate" || el.id === "grow" || el.id === "costGrow" || el.id === "bad") state[el.id] = Number(el.value);
  else return;
  // Slider pages are redrawn without replacing the slider that is being moved.
  const id = el.id, at = el.selectionStart;
  if (el.type === "range" || el.type === "checkbox") {
    const box = document.createElement("div"); box.innerHTML = VIEW[state.page](inst(state.kind));
    const a = document.querySelectorAll("main output"), b = box.querySelectorAll("output"); a.forEach((o, k) => { o.textContent = b[k]!.textContent; });
    const s = document.querySelectorAll("main [data-live]"), n = box.querySelectorAll("[data-live]"); for (const k of s.keys()) { const open = s[k]!.querySelector("details")?.open; s[k]!.innerHTML = n[k]!.innerHTML; const det = s[k]!.querySelector("details"); if (det && open) det.open = true; }
    return;
  }
  draw(); const f = document.getElementById(id) as HTMLInputElement; f.focus(); if (at !== null) f.setSelectionRange(at, at);
});
const tip = document.querySelector<HTMLElement>("#tip")!;
const showTip = (el: Element | null): void => {
  const t = el?.closest<HTMLElement>("[data-tip]");
  if (!t) { tip.hidden = true; return; }
  tip.textContent = t.dataset["tip"] ?? ""; tip.hidden = false;
  const r = t.getBoundingClientRect(), w = tip.offsetWidth;
  tip.style.left = `${Math.max(8, Math.min(innerWidth - w - 8, r.left + r.width / 2 - w / 2))}px`; tip.style.top = `${Math.max(8, r.top - tip.offsetHeight - 8)}px`;
};
document.addEventListener("pointerover", (e) => showTip(e.target as Element));
document.addEventListener("focusin", (e) => showTip(e.target as Element));
document.addEventListener("scroll", () => { tip.hidden = true; }, true);
resetWhatIf(); draw();
