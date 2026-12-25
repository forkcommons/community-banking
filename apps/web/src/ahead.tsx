import { useState } from "react";
import type { ReactNode } from "react";
import peers from "../../../data/peers.json";
import { full, pct, short } from "./api.ts";
import { Bars, Load, Table, Tile, useApp, useBank } from "./parts.tsx";
import type { Kind } from "./words.ts";

/** Tax on profit: 21% federal plus 8.4%, Colorado's top rate from 2027. See docs/real-costs.md. */
const TAX: Record<Kind, number> = { bank: 0.276, npo: 0.276, cu: 0, city: 0 };
/** Yearly loan losses in the hard years 4 to 6, from docs/research/bank-cost-budget.md. */
const HARD_LOSS = 1.28;
interface Year { assets: number; deposits: number; loans: number; owners: number; income: number; paid: number; running: number; loss: number; days: number }
/** The days that are closed this year, stretched to a full year. */
function useYear(): { y: Year | null; error: Error | null } {
  const { me } = useApp(), b = useBank<{ rows: { code: string; amount: number }[]; totals: { assets: number; deposits: number; loans: number; ownersMoney: number; income: number } }>("books"), c = useBank<{ day: string }[]>("closed");
  if (!b.data || !c.data) return { y: null, error: b.error ?? c.error };
  const v = (code: string): number => b.data!.rows.find((r) => r.code === code)?.amount ?? 0, days = c.data.filter((x) => x.day.startsWith(me.day.slice(0, 4))).length, k = days ? 365 / days : 0, t = b.data.totals;
  return { error: null, y: { assets: t.assets, deposits: t.deposits, loans: t.loans, owners: t.ownersMoney, days, income: t.income * k, paid: v("5000") * k, running: Math.round(((v("5100") + v("5110") + v("5120")) * k) / 100) * 100, loss: v("5200") * k } };
}
const Slide = ({ label, value, min, max, step, show, set }: { label: string; value: number; min: number; max: number; step: number; show: string; set: (n: number) => void }): ReactNode => <label className="slide"><span>{label}<output>{show}</output></span><input type="range" min={min} max={max} step={step} value={value} onChange={(e) => set(Number(e.target.value))} /></label>;
const Basis = ({ y }: { y: Year }): ReactNode => <p className="note">The start numbers come from the {y.days} closed days of this year. We stretched them to 365 days. This is simple math, not a forecast.</p>;

export function WhatIf(): ReactNode {
  const { me } = useApp(), { y, error } = useYear(), [at, set] = useState<{ cost?: number; loss?: number; rate?: number }>({});
  if (!y) return <Load error={error as never} />;
  if (!y.days) return <p>Close one day first. Then there are numbers to work with.</p>;
  const cost = at.cost ?? y.running / 100, loss = at.loss ?? (y.loss / y.loans) * 100, rate = at.rate ?? (y.paid / y.deposits) * 100;
  const result = y.income - cost * 100 - (y.loans * loss) / 100 - (y.deposits * rate) / 100, left = y.owners + result, line = me.bank.kind === "cu" ? 0.07 : 0.08, ratio = left / (y.assets + result);
  const p = peers[me.bank.kind], costs = p.points.map((x) => x.cost).sort((a, b) => a - b), mid = (costs[Math.floor((costs.length - 1) / 2)]! + costs[Math.ceil((costs.length - 1) / 2)]!) / 2, below = costs.filter((x) => x < cost).length;
  return <><div className="tiles"><Tile label="Result for a year" value={`${result >= 0 ? "+" : ""}${short(result)}`} note={TAX[me.bank.kind] ? "Before tax" : undefined} /><Tile label="Owners' money after it" value={short(left)} note={`Now it is ${short(y.owners)}`} /><Tile label="Safety level" value={pct(ratio)} note={ratio > line ? `Above the ${pct(line, 0)} safety line` : `Below the ${pct(line, 0)} safety line`} /><Tile label="How long the money lasts" value={result >= 0 ? "It grows" : `${(y.owners / -result).toFixed(1)} years`} /></div>
    <div className="cols"><section><Slide label="Running cost for a year" value={cost} min={0} max={(y.running / 100) * 2.5} step={10_000} show={short(cost * 100)} set={(n) => set({ ...at, cost: n })} /><Slide label="Loans that are never paid back" value={loss} min={0} max={5} step={0.05} show={`${loss.toFixed(2)}%`} set={(n) => set({ ...at, loss: n })} /><Slide label="Interest that it pays on deposits" value={rate} min={0} max={6} step={0.05} show={`${rate.toFixed(2)}%`} set={(n) => set({ ...at, rate: n })} /><button className="reset" onClick={() => set({})}>Put them back</button><Basis y={y} /></section>
      <section><h2>{p.title}</h2><p>The middle one of {costs.length} real institutions spent <b>{short(mid * 100)}</b>. {below} of them spent less than your number, and {costs.length - below} spent as much or more.</p><p className="note">{p.points.length} institutions of about this size. Source: <a href={p.url} target="_blank" rel="noopener noreferrer">{p.source}</a>.</p></section></div></>;
}
export function Ten(): ReactNode {
  const { me } = useApp(), { y, error } = useYear(), [grow, setGrow] = useState(3), [costGrow, setCost] = useState(3), [bad, setBad] = useState<number | null>(null), [hard, setHard] = useState(false);
  if (!y) return <Load error={error as never} />;
  if (!y.days) return <p>Close one day first. Then there are numbers to work with.</p>;
  const tax = TAX[me.bank.kind], lossPct = bad ?? Math.min(5, (y.loss / y.loans) * 100), earn = y.income / y.assets, lent = y.loans / y.assets, depRate = y.paid / y.deposits, line = me.bank.kind === "cu" ? 0.07 : 0.08;
  const out: { result: number; tax: number; left: number; ratio: number }[] = [];
  let dep = y.deposits, left = y.owners, assets = y.assets, cost = y.running, past = 0;
  for (let n = 1; n <= 10 && left > 0; n++) {
    const next = dep * (1 + grow / 100), mid = (assets + next + left) / 2; cost *= 1 + costGrow / 100;
    const loss = hard && n >= 4 && n <= 6 ? Math.max(lossPct, HARD_LOSS) : lossPct, before = mid * earn - ((dep + next) / 2) * depRate - cost - (mid * lent * loss) / 100;
    // Past losses can cancel up to 80% of a later year's profit.
    const use = Math.min(past, 0.8 * Math.max(0, before)), t = Math.round(tax * Math.max(0, before - use)); past += Math.max(0, -before) - use;
    const result = Math.round(before) - t; left += result; dep = next; assets = dep + left; out.push({ result, tax: t, left, ratio: left / assets });
  }
  const end = out.at(-1)!, gone = end.left <= 0, low = Math.min(...out.map((x) => x.ratio));
  return <><div className="tiles"><Tile label={gone ? "Until the money is gone" : "Ten years together"} value={short(out.reduce((t, x) => t + x.result, 0))} note={tax ? "After tax on profit" : me.bank.kind === "cu" ? "A credit union pays no tax on profit" : "No tax counted. The law is not settled."} /><Tile label="Years with a loss" value={`${out.filter((x) => x.result < 0).length} of ${out.length}`} /><Tile label="Owners' money at the end" value={gone ? "None left" : short(end.left)} note={gone ? `Gone in year ${out.length}` : `It starts at ${short(y.owners)}`} /><Tile label="Lowest safety level" value={gone ? "0%" : pct(low)} note={low > line && !gone ? `Above the ${pct(line, 0)} safety line` : `Below the ${pct(line, 0)} safety line`} /></div>
    <div className="cols"><section><Slide label="Deposits grow each year by" value={grow} min={0} max={10} step={0.1} show={`${grow.toFixed(1)}%`} set={setGrow} /><Slide label="Running costs grow each year by" value={costGrow} min={0} max={10} step={0.1} show={`${costGrow.toFixed(1)}%`} set={setCost} /><Slide label="Loans that are never paid back each year" value={lossPct} min={0} max={5} step={0.05} show={`${lossPct.toFixed(2)}%`} set={setBad} /><label className="check"><input type="checkbox" checked={hard} onChange={(e) => setHard(e.target.checked)} />Add a hard time in years 4 to 6. Bad loans are then at least 1.28% a year.</label><Basis y={y} /></section>
      <section><h2>Earned or lost each year</h2><Bars values={out.map((x) => x.result)} names={out.map((_, i) => String(i + 1))} tips={out.map((_, i) => `Year ${i + 1}`)} label="Result for each year" /></section></div>
    <h2>Year by year</h2><Table heads={["Year", ">Tax on profit", ">Earned or lost", ">Owners' money", ">Safety level"]} rows={out.map((x, i) => [i + 1, full(x.tax), full(x.result), full(x.left), pct(x.ratio)])} /></>;
}
