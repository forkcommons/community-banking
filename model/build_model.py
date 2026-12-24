"""Builds public-bank-model.xlsx with live formulas, and checks it against a separate Python calculation.
Run:  uv run --with openpyxl python build_model.py          (writes the workbook)
      uv run --with openpyxl python build_model.py --check  (after LibreOffice has recalculated it)"""
import sys
from openpyxl import Workbook, load_workbook
from openpyxl.styles import Font, PatternFill, Alignment, Border, Side
from openpyxl.utils import get_column_letter as CL
from openpyxl.chart import LineChart, Reference

Y = range(10)
# Running-cost tables: docs/bank-cost-budget.md, thousands of dollars, year 1 = 2027. Assets the tables assume, $ millions.
A = [3217, 3375, 3813, 3975, 4139, 4427, 4599, 4776, 5143, 5340]; Aa = [60, 90, 115, 135, 150, 165, 175, 185, 195, 200]
B = [4399, 4891, 5448, 5687, 6395, 6563, 7292, 7571, 8341, 8653]; Ba = [75, 120, 160, 200, 235, 265, 290, 315, 335, 350]
C = [6242, 6907, 7750, 8107, 9173, 9454, 10323, 10751, 11680, 12160]; Ca = [80, 140, 195, 245, 290, 330, 365, 400, 430, 450]
RAMP = [.25, .5, .75, .9, 1, 1.03, 1.0609, 1.0927, 1.1255, 1.1593]
gov = lambda top: [round(top * r, 2) for r in RAMP]
NEWLOANS = [.20, .35, .45, .55, .60, .60, .60, .60, .60, .60]
WHOLE = [.20, .35, .45, .50, .50, .50, .50, .50, .50, .50]     # lower, so that letters of credit can protect all government money
m = lambda t: [round(x / 1000, 3) for x in t]
ACQ_A, ACQ_E = 290.0, 29.3                      # median bank sold in 2026 (assets); 10.1% equity, FDIC median
ACQ_D, ACQ_L = ACQ_A - ACQ_E, round(ACQ_A * .66, 1)
bcost = [round((ACQ_A * .0265 + .8) * 1.03 ** t, 3) for t in Y]
bassets = [round(ACQ_A * 1.03 ** t, 1) for t in Y]
bpub = lambda keep: [round(ACQ_D * keep * 1.03 ** t, 2) for t in Y]

P = [  # key, label, format, source or reason
 ("cap", "Money put in by the governments ($M)", "0.0", "Set so that the capital ratio stays above 9% in normal years. The legal floor for a new bank is 8% for 3 years. This says how much, not where it comes from."),
 ("pre", "Cost before opening, or cost to buy and convert ($M)", "0.0", "bank-cost-budget.md, section 2. Purchase: our estimate."),
 ("ptax", "Tax bill caused by the purchase ($M)", "0.0", "27.6% of the price paid above net worth. 26 CFR 1.337(d)-4 taxes a company that moves its assets to a government body. The real bill depends on the seller."),
 ("acqA", "Assets of the bank that is bought ($M)", "0.0", "Median bank sold in 2026, Olsen Palmer in ABA Banking Journal, Dec 4, 2026."),
 ("acqE", "Its net worth ($M)", "0.0", "10.1% of assets: median for US banks of $200M to $400M, FDIC, 2025."),
 ("mult", "Price paid, times net worth", "0.00", "1.48: median 2026 deal, same source as above."),
 ("acqL", "Its loans ($M)", "0.0", "66% of assets: FDIC median, Colorado and US, 2025."),
 ("ls", "Loan yield above the Fed rate", "0.00%", "New banks earned 6.94% in 2025, about 2.7 points above the Fed rate. We use 2.4, because partners keep a fee. Bought bank 2.6: middle banks were 2.4 above in 2025 and 3.3 above in 2019 (bank_rates.py)."),
 ("ss", "Safe bond yield above the Fed rate", "0.00%", "2-year Treasury is 0.7 above the Fed rate on Dec 22, 2026. We use 0.3. Bought bank: 0, because it holds older, lower-paying bonds."),
 ("ps", "What governments earn in pools, above the Fed rate", "0.00%", "COLOTRUST PLUS+ 4.29% against 4.14% on Dec 22 to 23, 2026."),
 ("op", "Part of government money that is daily cash", "0%", "city-money.md: $25M of $75M."),
 ("ob", "Rate paid on daily cash, share of the Fed rate", "0%", "Our choice. The rest earns the full pool rate, so a government does not lose income."),
 ("pb", "Rate paid on people's money, share of the Fed rate", "0%", "Middle banks of $200M to $400M paid 1.86% in 2025, about 44% of the Fed rate (bank_rates.py). Lending authority: this row is its bond interest, about 5.5%."),
 ("nii", "Fees, share of assets", "0.00%", "New banks 0.19%, middle banks of $200M to $400M 0.42% in 2025, FDIC. We use 0.36% for the bought bank."),
 ("res", "Set aside for each new dollar of loans", "0.00%", "bank-cost-budget.md, section 8."),
 ("ne", "Assets that earn nothing, share of deposits", "0.0%", "Our estimate: building, equipment, cash in transit."),
 ("rs", "Government money swapped into insured accounts", "0%", "C.R.S. 24-75-603(4). Federal limits on swapped money must be checked."),
 ("rf", "Yearly fee on swapped money", "0.000%", "Not found. Our estimate."),
 ("lf", "Yearly fee for a Home Loan Bank letter of credit", "0.000%", "1/8%: FHLBank Topeka guide for Colorado."),
 ("lv", "What the Home Loan Bank accepts of the loans", "0%", "Its sample report shows about 57% to 75% by loan type. We use 60%."),
 ("ng", "Number of governments", "0", "Each gets $500,000 of federal insurance here."),
 ("mc", "Cost of each extra dollar of assets", "0.00%", "Our estimate. 1.2% for a bank that serves only governments; the budget tables imply 0.7% to 0.8%. 1.5% for a bank that serves the public, which needs more staff."),
 ("cm", "Cost change (1 = no change)", "0.00", "Used in the hard tests."),
 ("inf", "Cost growth each year", "0.0%", "Same as the budget tables."),
 ("cb", "Year of the cost table's first year", "0", "2027 for the budget tables."),
 ("bs", "Safe bonds compared with, yield above the Fed rate", "0.00%", "Same as the bank's own new bonds, so the test is fair."),
 ("by", "Second bond test: fixed yield", "0.00%", "5-year Treasury, December 2026: 4.86%."),
 ("dr", "Interest if the cities borrow the money", "0.0%", "Our estimate for taxable city bonds, paid back over 30 years."),
 ("oy", "Opening year", "0", "Law first, then charter and insurance. Our estimate."),
 ("tax", "Tax rate if the IRS says no", "0.0%", "21% federal plus the top Colorado rate from 2027, 8.4%."),
]
base = dict(cap=0, pre=3.3, ptax=0, bs=.003, by=.0486, dr=.055, acqA=0, acqE=0, mult=0, acqL=0, ls=.024, ss=.003, ps=.001, op=.33, ob=.5, pb=.45, nii=.0015, res=.0125, ne=.015,
            rs=.15, rf=.00125, lf=.00125, lv=.60, ng=4, mc=.012, cm=1, inf=.03, cb=2027, oy=2030, tax=.276)
V = [("gov", "Government deposits, year end ($M)"), ("pub", "People and business deposits, year end ($M)"), ("lt", "Loans, share of deposits plus net worth"),
     ("cost", "Running cost from the budget table ($M)"), ("ca", "Assets that the budget table assumes ($M)"), ("nco", "Loans that go bad, per year"), ("pol", "Fed rate"), ("lag", "Loans and bonds pay less than the normal gap by this much (minus = more)")]
Z = [0.0] * 10; N = [.0034] * 10; R = [.034] * 10
def S(name, title, cap, gov_, pub, lt, cost, ca, nco=None, pol=None, lag=None, **k):
    return dict(name=name, title=title, p={**base, "cap": cap, **k}, v=dict(gov=gov_, pub=pub, lt=lt, cost=cost, ca=ca, nco=nco or N, pol=pol or R, lag=lag or Z))
buy = dict(pre=5.0, ptax=3.9, mc=.015, acqA=ACQ_A, acqE=ACQ_E, mult=1.48, acqL=ACQ_L, ls=.026, ss=.0, nii=.0036, cb=2030)
def BUY(name, title, cap=60, g=120, nco=None, pol=None, lag=None, keep=.90, **k): return S(name, title, cap, gov(g), bpub(keep), [.66] * 10, bcost, bassets, nco, pol, lag, **{**buy, **k})
def REG(name, title, cap=70, g=550, nco=None, pol=None, lag=None, **k): return S(name, title, cap, gov(g), Z, WHOLE, m(A), Aa, nco, pol, lag, **{"ng": 8, "pre": 3.5, **k})
REC = [.0034] * 3 + [.0128] * 3 + [.0034] * 4; BAD = [.0034] * 3 + [.028, .028, .02] + [.0034] * 4; LOW = [.034, .02] + [.01] * 8; UP = [.034] * 3 + [.059] * 3 + [.034] * 4; LOWH = [0.0, -.004] + [-.008] * 8; UPLAG = [0.0] * 3 + [.018, .012, .006] + [0.0] * 4
MAIN = [
 S("1 City alone", "One city starts a new bank, for government money only", 38, gov(75), Z, NEWLOANS, m(A), Aa, ng=1, pre=3.0),
 S("2 Four govts", "Four governments start a new bank, for government money only", 45, gov(275), Z, WHOLE, m(A), Aa),
 REG("3 Region", "Eight governments start a new bank, for government money only"),
 S("4 New + public", "Four governments start a new bank that also serves the public", 75, gov(275), gov(100), NEWLOANS, m(C), Ca, pre=4.9, nii=.003, mc=.015),
 BUY("5 Take over", "Four governments' authority takes over a healthy local bank"),
 S("6 Lender only", "A lending authority with no deposits, allowed today", 20, Z, [2, 6, 12, 16, 20] + [20] * 5, [.6, .8, .9, .9, .9] + [.9] * 5, [round(1.0 * 1.03 ** t, 3) for t in Y], [99] * 10,
   nco=[.0057] * 10, pre=.6, pb=1.62, nii=0, ne=0, oy=2027),
 BUY("7 Nonprofit", "An independent nonprofit takes over the same local bank, allowed today", g=60, pre=4.0, ptax=0),
]
STRESS = [
 BUY("5a", "Take over: deep recession in years 4 to 6", nco=REC), BUY("5b", "Take over: worst tenth of banks in 2009 to 2011", nco=BAD), BUY("5c", "Take over: Fed rate falls to 1% and stays, loan rates as in past low years", pol=LOW, lag=LOWH), BUY("5k", "Take over: the same, but loan rates fall just as far", pol=LOW),
 BUY("5d", "Take over: 5c and a deep recession, together", pol=LOW, lag=LOWH, nco=REC), BUY("5e", "Take over: Fed rate jumps to 5.9% for three years", pol=UP, lag=UPLAG),
 BUY("5f", "Take over: a quarter of the customers' money leaves", keep=.75), BUY("5g", "Take over: costs 15% higher", cm=1.15), BUY("5h", "Take over: price is 1.8 times net worth", mult=1.8, ptax=6.5),
 BUY("5i", "Take over: no government deposits come at all", g=0), BUY("5j", "Take over: governments bring much more, $275M", g=275),
 REG("3a", "Region: with the loan yield and fees of the bought bank", ls=.026, nii=.0036), REG("3b", "Region: deep recession in years 4 to 6", nco=REC), REG("3c", "Region: Fed rate falls to 1% and stays", pol=LOW), REG("3d", "Region: costs 15% higher", cm=1.15),
]
ALL = MAIN + STRESS

def run(s):
    p, v = s["p"], s["v"]; price = p["acqE"] * p["mult"]; gw = price - p["acqE"] if p["acqA"] else 0
    r0 = p["res"] * p["acqL"]; D = p["acqA"] - p["acqE"]; te = p["cap"] - p["pre"] - p["ptax"] - price + p["acqE"]; L = p["acqL"]; Rv = r0; SC = D + te - (L - Rv); G = 0; Q = D; nol = 0; out = []
    for t in Y:
        g, q = v["gov"][t], v["pub"][t]; dep = g + q; L1 = v["lt"][t] * (dep + te); al = (L + L1) / 2; pol = v["pol"][t]
        nc = al * v["nco"][t]; prov = nc + p["res"] * (L1 - L); R1 = Rv + prov - nc
        ne1 = p["ne"] * dep; S1x = dep + te - (L1 - R1); earn = max(0, (SC + S1x) / 2 - ne1)
        lag = v["lag"][t]; inc = al * (pol + p["ls"] - lag) + earn * (pol + p["ss"] - lag)
        ic = (G + g) / 2 * (p["op"] * p["ob"] * pol + (1 - p["op"]) * (pol + p["ps"])) + (Q + q) / 2 * p["pb"] * pol
        need = 1.02 * max(0, g * (1 - p["rs"]) - .5 * p["ng"]); lc = max(0, need - .95 * S1x); prot = lc * p["lf"] + g * p["rs"] * p["rf"]
        cost = (v["cost"][t] * (1 + p["inf"]) ** (p["oy"] - p["cb"]) + p["mc"] * max(0, dep + te - v["ca"][t])) * p["cm"]
        fees = p["nii"] * (dep + te); ni = inc - ic + fees - prot - cost - prov
        use = min(nol, .8 * max(0, ni)); tx = p["tax"] * max(0, ni - use); nol = nol - use + max(0, -ni)
        te1 = te + ni; assets = dep + te1
        out.append(dict(ni=ni, at=ni - tx, te=te1, assets=assets, ratio=te1 / assets, loans=L1, cost=cost, lc=lc, room=min(p["lv"] * L1, .4 * assets), inc=inc, ic=ic))
        te, L, Rv, SC, G, Q = te1, L1, R1, assets - (L1 - R1), g, q
    return out

F, H, INP = Font(name="Arial", size=10), Font(name="Arial", size=10, bold=True), Font(name="Arial", size=10, color="0000FF")
TITLE = Font(name="Arial", size=14, bold=True); HEAD = PatternFill("solid", fgColor="DCEBE7"); TOP = Border(top=Side(style="thin")); WR = Alignment(wrap_text=True, vertical="top")
def put(ws, r, c, v, font=F, fmt=None, fill=None):
    x = ws.cell(r, c, v); x.font = font
    if fmt: x.number_format = fmt
    if fill: x.fill = fill
    return x
wb = Workbook(); summ = wb.active; summ.title = "Summary"; inp = wb.create_sheet("Inputs"); yr = wb.create_sheet("Yearly inputs")
put(inp, 1, 1, "Inputs", TITLE); put(inp, 2, 1, "Blue numbers are inputs. Change them and every sheet updates. Money is in millions of dollars.")
put(inp, 4, 1, "Input", H, fill=HEAD)
for j, s in enumerate(ALL): put(inp, 4, 2 + j, s["name"], H, fill=HEAD).alignment = WR
nc = 2 + len(ALL); put(inp, 4, nc, "Where it comes from", H, fill=HEAD); PR = {}
for i, (k, lab, fmt, src) in enumerate(P):
    PR[k] = 5 + i; put(inp, 5 + i, 1, lab); put(inp, 5 + i, nc, src)
    for j, s in enumerate(ALL): put(inp, 5 + i, 2 + j, s["p"][k], INP, fmt)
inp.column_dimensions["A"].width = 52; inp.column_dimensions[CL(nc)].width = 120; inp.freeze_panes = "B5"
put(yr, 1, 1, "Inputs for each year", TITLE); YR = {}; r = 3
for j, s in enumerate(ALL):
    put(yr, r, 1, f'{s["name"]}: {s["title"]}', H, fill=HEAD)
    for t in Y: put(yr, r, 2 + t, f"Year {t+1}", H, fill=HEAD)
    for i, (k, lab) in enumerate(V):
        YR[j, k] = r + 1 + i; put(yr, r + 1 + i, 1, lab)
        for t in Y: put(yr, r + 1 + i, 2 + t, s["v"][k][t], INP, "0.00%" if k in ("nco", "pol", "lag") else "0%" if k == "lt" else "0.0" if k != "cost" else "0.00")
    r += len(V) + 2
yr.column_dimensions["A"].width = 62; yr.freeze_panes = "B3"
ROWS = ["gov", "pub", "dep", "loans", "reserve", "safe", "gw", "assets", "te", "ratio", "b1", "yl", "ys", "ig", "ip", "fees", "prot", "cost", "ncoD", "prov", "ni", "cum", "b2", "nol", "taxd", "at", "b3", "need", "lc", "room", "lcok", "roll", "bs", "opp", "opp2"]
LAB = dict(gov="Government deposits", pub="People and business deposits (scenario 6: its bonds)", dep="All deposits", loans="Loans", reserve="Set aside for bad loans", safe="Cash, safe bonds and other assets", gw="Price paid above net worth (does not count as capital)", assets="All assets, without that premium", te="Net worth that protects depositors", ratio="Capital ratio",
 yl="Interest from loans", ys="Interest from cash and safe bonds", ig="Interest paid to governments", ip="Interest paid to people and businesses", fees="Fees", prot="Letters of credit and swap fees", cost="Running cost", ncoD="Loans that went bad", prov="Charge for bad loans", ni="PROFIT OR LOSS, before any tax", cum="Total since opening",
 nol="Past losses left to use", taxd="Tax, if the IRS says no", at="Profit or loss after that tax", need="Protection that government deposits need", lc="Part from letters of credit", room="Most letters of credit it can get", lcok="Is there enough?", roll="Check: cash movement agrees (0)", bs="Check: both sides of the books agree (0)", opp="The same money in short safe bonds instead", opp2="The same money in 5-year Treasury bonds instead")
def block(ws, r0, j, s):
    c = "Inputs!$" + CL(2 + j) + "$"; I = {k: c + str(PR[k]) for k in PR}; row = {k: r0 + 2 + i for i, k in enumerate(ROWS)}
    put(ws, r0, 1, f'{s["name"]}: {s["title"]}', TITLE if r0 == 1 else H); put(ws, r0 + 1, 1, "Millions of dollars", H, fill=HEAD); put(ws, r0 + 1, 2, "Opening", H, fill=HEAD)
    for t in Y: put(ws, r0 + 1, 3 + t, f"Year {t+1}", H, fill=HEAD)
    for k, n in (("b1", "Income and cost"), ("b2", "If it had to pay tax"), ("b3", "Safety of government money, and checks")): put(ws, row[k], 1, n, H)
    q = lambda k, col: f"{CL(col)}{row[k]}"
    o = dict(gov="=0", pub=f"={I['acqA']}-{I['acqE']}", loans=f"={I['acqL']}", reserve=f"={I['res']}*{I['acqL']}", gw=f"={I['acqE']}*({I['mult']}-1)*({I['acqA']}>0)", te=f"={I['cap']}-{I['pre']}-{I['ptax']}-{I['acqE']}*{I['mult']}+{I['acqE']}", cum="=0", nol="=0", opp=f"={I['cap']}", opp2=f"={I['cap']}",
             dep=f"={q('gov',2)}+{q('pub',2)}", assets=f"={q('dep',2)}+{q('te',2)}", safe=f"={q('assets',2)}-{q('loans',2)}+{q('reserve',2)}", ratio=f"={q('te',2)}/{q('assets',2)}")
    for k in ROWS:
        if k in LAB: put(ws, row[k], 1, LAB[k], H if k in ("ni", "ratio", "te") else F)
        if k in o: put(ws, row[k], 2, o[k], F, "0.0%" if k == "ratio" else "#,##0.0;-#,##0.0")
    for t in Y:
        x, pc = 3 + t, 2 + t; y = lambda k: f"'Yearly inputs'!{CL(2+t)}{YR[j,k]}"; a = lambda k: q(k, x); b = lambda k: q(k, pc)
        pre_s = f"({a('dep')}+{b('te')}-{a('loans')}+{a('reserve')})"
        f = dict(gov=f"={y('gov')}", pub=f"={y('pub')}", dep=f"={a('gov')}+{a('pub')}", loans=f"={y('lt')}*({a('dep')}+{b('te')})", reserve=f"={b('reserve')}+{a('prov')}-{a('ncoD')}", gw=f"={b('gw')}",
          te=f"={b('te')}+{a('ni')}", assets=f"={a('dep')}+{a('te')}", safe=f"={a('assets')}-{a('loans')}+{a('reserve')}", ratio=f"={a('te')}/{a('assets')}",
          yl=f"=({b('loans')}+{a('loans')})/2*({y('pol')}+{I['ls']}-{y('lag')})", ys=f"=MAX(0,({b('safe')}+{pre_s})/2-{I['ne']}*{a('dep')})*({y('pol')}+{I['ss']}-{y('lag')})",
          ig=f"=-({b('gov')}+{a('gov')})/2*({I['op']}*{I['ob']}*{y('pol')}+(1-{I['op']})*({y('pol')}+{I['ps']}))", ip=f"=-({b('pub')}+{a('pub')})/2*{I['pb']}*{y('pol')}", fees=f"={I['nii']}*({a('dep')}+{b('te')})",
          prot=f"=-({a('lc')}*{I['lf']}+{a('gov')}*{I['rs']}*{I['rf']})", cost=f"=-({y('cost')}*(1+{I['inf']})^({I['oy']}-{I['cb']})+{I['mc']}*MAX(0,{a('dep')}+{b('te')}-{y('ca')}))*{I['cm']}",
          ncoD=f"=({b('loans')}+{a('loans')})/2*{y('nco')}", prov=f"={a('ncoD')}+{I['res']}*({a('loans')}-{b('loans')})", ni=f"={a('yl')}+{a('ys')}+{a('ig')}+{a('ip')}+{a('fees')}+{a('prot')}+{a('cost')}-{a('prov')}", cum=f"={b('cum')}+{a('ni')}",
          nol=f"={b('nol')}-MIN({b('nol')},0.8*MAX(0,{a('ni')}))+MAX(0,-{a('ni')})", taxd=f"=-{I['tax']}*MAX(0,{a('ni')}-MIN({b('nol')},0.8*MAX(0,{a('ni')})))", at=f"={a('ni')}+{a('taxd')}",
          need=f"=1.02*MAX(0,{a('gov')}*(1-{I['rs']})-0.5*{I['ng']})", lc=f"=MAX(0,{a('need')}-0.95*{pre_s})", room=f"=MIN({I['lv']}*{a('loans')},0.4*{a('assets')})", lcok=f'=IF({a("lc")}<={a("room")},"Yes","NO")',
          roll=f"=ROUND({b('safe')}+({a('dep')}-{b('dep')})+{a('ni')}+{a('prov')}-{a('ncoD')}-({a('loans')}-{b('loans')})-{a('safe')},6)", bs=f"=ROUND({a('loans')}-{a('reserve')}+{a('safe')}-{a('dep')}-{a('te')},6)", opp=f"={b('opp')}*(1+{y('pol')}+{I['bs']})", opp2=f"={b('opp2')}*(1+{I['by']})")
        for k, e in f.items():
            z = put(ws, row[k], x, e, H if k in ("ni", "ratio", "te") else F, "0.0%" if k == "ratio" else "0" if k in ("roll", "bs") else "#,##0.00;-#,##0.00" if k in ("yl", "ys", "ig", "ip", "fees", "prot", "cost", "ncoD", "prov", "ni", "cum", "taxd", "at", "nol") else "#,##0.0;-#,##0.0")
            if k == "ni": z.border = TOP
    return row
LOC = {}
for j, s in enumerate(MAIN):
    ws = wb.create_sheet(s["name"]); LOC[j] = (ws.title, block(ws, 1, j, s)); ws.column_dimensions["A"].width = 56; ws.freeze_panes = "B3"
st = wb.create_sheet("Hard tests"); st.column_dimensions["A"].width = 62; r = 1
for k, s in enumerate(STRESS):
    j = len(MAIN) + k; LOC[j] = (st.title, block(st, r, j, s)); r += len(ROWS) + 4
hd = ["Setup", "What it is", "Money put in", "First year with a profit", "Year 1", "Year 3", "Year 5", "Year 10", "Total over 10 years", "Lowest capital ratio", "Assets, year 10", "Net worth in year 10, tax free", "Net worth in year 10, if taxed", "Price paid above net worth, not included", "Same money in short safe bonds", "Same money in 5-year Treasury bonds", "Total over 10 years, if taxed", "Yearly payment if the money is borrowed", "Government money protected?"]
put(summ, 1, 1, "Public bank money model: results", TITLE); put(summ, 2, 1, "Millions of dollars. A made-up example built on real averages. It is a test of ideas, not a forecast. Profit is before tax unless stated.")
for i, h in enumerate(hd): put(summ, 4, 1 + i, h, H, fill=HEAD).alignment = WR
for j, s in enumerate(ALL):
    n, row = LOC[j]; r = 5 + j + (1 if j >= len(MAIN) else 0); c = lambda k, t: f"'{n}'!{CL(3+t)}{row[k]}"; rg = lambda k: f"'{n}'!C{row[k]}:L{row[k]}"
    if j == len(MAIN): put(summ, r - 1, 1, "Hard tests", H, fill=HEAD)
    vals = [s["name"], s["title"], f"=Inputs!{CL(2+j)}{PR['cap']}", f'=IFERROR(MATCH(TRUE,INDEX({rg("ni")}>0,0),0),"None in 10 years")', *[f"={c('ni', t)}" for t in (0, 2, 4, 9)], f"={c('cum', 9)}", f"=MIN({rg('ratio')})", f"={c('assets', 9)}", f"={c('te', 9)}", f"={c('te', 9)}+SUM({rg('taxd')})", f"={c('gw', 9)}", f"={c('opp', 9)}", f"={c('opp2', 9)}", f"=SUM({rg('at')})", f"=-PMT(Inputs!{CL(2+j)}{PR['dr']},30,Inputs!{CL(2+j)}{PR['cap']})", f'=IF(COUNTIF({rg("lcok")},"NO")=0,"Yes","NO")']
    for i, v in enumerate(vals): put(summ, r, 1 + i, v, F, "0.0%" if i == 9 else "0" if i in (3, 10) else "#,##0.0;-#,##0.0").alignment = WR if i == 1 else Alignment(vertical="top")
r = 5 + len(ALL) + 3; put(summ, r, 1, "No setup pays any cash to its members in these 10 years. All profit stays in the bank. Yearly loan payments are not part of the bank's result.")
put(summ, r + 1, 1, "All checks (must be 0)", H); put(summ, r + 1, 3, "=" + "+".join(f"SUMPRODUCT(ABS('{n}'!C{w[k]}:L{w[k]}))" for n, w in LOC.values() for k in ("roll", "bs")), H, "0")
for i, w in enumerate([16, 58, 11, 13, 9, 9, 9, 9, 12, 11, 11, 12, 12, 13, 13, 13, 12, 13, 13]): summ.column_dimensions[CL(1 + i)].width = w
summ.row_dimensions[4].height = 62; summ.freeze_panes = "C5"
ch = wb.create_sheet("Chart"); put(ch, 1, 1, "Profit or loss each year, millions of dollars", TITLE); put(ch, 3, 1, "Year", H)
for t in Y: put(ch, 4 + t, 1, t + 1)
for j, s in enumerate(MAIN):
    n, row = LOC[j]; put(ch, 3, 2 + j, s["name"], H)
    for t in Y: put(ch, 4 + t, 2 + j, f"='{n}'!{CL(3+t)}{row['ni']}", F, "0.0")
lc = LineChart(); lc.height, lc.width = 11, 22; lc.title = "Profit or loss each year ($M)"; lc.add_data(Reference(ch, min_col=2, max_col=8, min_row=3, max_row=13), titles_from_data=True); lc.set_categories(Reference(ch, min_col=1, min_row=4, max_row=13)); lc.x_axis.delete = lc.y_axis.delete = False; ch.add_chart(lc, "A16")
for ws in wb: ws.page_setup.orientation = "landscape"; ws.page_setup.fitToWidth = 1; ws.page_setup.fitToHeight = 0; ws.sheet_properties.pageSetUpPr.fitToPage = True

if "--check" in sys.argv:
    w = load_workbook("public-bank-model.xlsx", data_only=True); bad = 0; worst = 0
    for ws in w:
        for line in ws.iter_rows():
            for x in line:
                if isinstance(x.value, str) and x.value.startswith("#"): bad += 1; print("error cell", ws.title, x.coordinate, x.value)
    for j, s in enumerate(ALL):
        n, row = LOC[j]
        for t, o in enumerate(run(s)):
            for k, e in (("ni", "ni"), ("at", "at"), ("te", "te"), ("assets", "assets"), ("ratio", "ratio"), ("lc", "lc")): worst = max(worst, abs(w[n].cell(row[k], 3 + t).value - o[e]))
    print("largest difference from the separate calculation:", worst, "| error cells:", bad); sys.exit(bad > 0 or worst > 1e-6)
if "--show" in sys.argv:
    for s in ALL:
        o = run(s); print(f'{s["name"]:14} cap {s["p"]["cap"]:4} NI', [round(x["ni"], 1) for x in o], "sum", round(sum(x["ni"] for x in o), 1), "minratio %.1f%%" % (100 * min(x["ratio"] for x in o)), "tx", round(sum(x["at"] for x in o),1), "NW", round(o[-1]["te"],1), "taxed", round(o[-1]["te"]-sum(x["ni"]-x["at"] for x in o),1), "cost%% %.2f" % (100 * o[-1]["cost"] / o[-1]["assets"]), "LC ok", all(x["lc"] <= x["room"] for x in o))
else: wb.save("public-bank-model.xlsx")
