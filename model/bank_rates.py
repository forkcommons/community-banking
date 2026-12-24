"""Middle rates of US banks with $200M to $400M in assets, open before 2012, no trust companies. Source: FDIC year-end reports.
Each rate is a year's income or cost divided by the average of the opening and closing balance."""
import json, statistics as s, urllib.parse, urllib.request
F = "CERT,NAME,ESTYMD,ASSET,ILNDOM,LNLSGR,EDEPDOM,DEPDOM,ISC,SC,NONII,NONIX,NTLNLS,NETINC"
FED = {2017: 1.00, 2018: 1.79, 2019: 2.16, 2020: .37, 2021: .08, 2022: 1.68, 2023: 5.02, 2024: 5.14, 2025: 4.2}  # yearly average, rounded
def pull(y):
    q = urllib.parse.urlencode({"filters": f"REPDTE:{y}1231 AND ASSET:[100000 TO 600000]", "fields": F, "limit": 10000})
    return {r["data"]["CERT"]: r["data"] for r in json.load(urllib.request.urlopen("https://api.fdic.gov/banks/financials?" + q, timeout=90))["data"]}
n = lambda x: x if isinstance(x, (int, float)) else 0
def year(r):
    e = str(r.get("ESTYMD") or ""); return int(e[-4:]) if "/" in e else int(e[:4] or 0)
P = {y: pull(y) for y in range(2016, 2026)}; keep = []
print("year banks | loan yield, above Fed rate | deposit cost | bond yield | fees/assets | cost/assets | loan losses")
for y in FED:
    L = []
    for c, r in P[y].items():
        q = P[y - 1].get(c)
        if not q or "trust" in r["NAME"].lower() or year(r) >= 2012 or not 2e5 <= r["ASSET"] < 4e5: continue
        a = lambda k: (n(r[k]) + n(q[k])) / 2
        if min(a("LNLSGR"), a("DEPDOM"), a("SC")) < 5000: continue
        L.append([n(r["ILNDOM"]) / a("LNLSGR"), n(r["EDEPDOM"]) / a("DEPDOM"), n(r["ISC"]) / a("SC"), n(r["NONII"]) / a("ASSET"), n(r["NONIX"]) / a("ASSET"), n(r["NTLNLS"]) / a("LNLSGR")])
    m = [100 * s.median(x[i] for x in L) for i in range(6)]; keep.append(m[0] - FED[y])
    print(y, len(L), "| %.2f %+.2f | %.2f | %.2f | %.2f | %.2f | %.2f" % (m[0], m[0] - FED[y], *m[1:]))
print("middle loan spread over these years: %+.2f" % s.median(keep))
