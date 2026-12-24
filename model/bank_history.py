import json,statistics as s,collections
D={int(k):v for k,v in json.load(open('fdic_all.json')).items()}
F=json.load(open('failures.json'))
fail={}
for r in F: 
    d=str(r['FAILDATE']); y=int(d[-4:]) if '/' in d else int(d[:4]); fail.setdefault(r['CERT'],y)
def oy(r):
    e=str(r.get('ESTYMD') or ''); return int(e[-4:]) if '/' in e else int(e[:4]) if e[:4].isdigit() else 0
num=lambda x:x if isinstance(x,(int,float)) else 0
tru=lambda r:'trust' in r['NAME'].lower() and not num(r['LNLSNET'])
print('year banks lost% agg_ROA% failures | <300M & >10yrs old: n lost%')
fy=collections.Counter(fail.values())
for y in sorted(D):
    R=D[y];a=sum(num(r['ASSET']) for r in R); L=sum(num(r['NETINC'])<0 for r in R)
    o=[r for r in R if num(r['ASSET'])<3e5 and y-oy(r)>10 and num(r['LNLSNET'])>0]
    if y%1==0: print(y,len(R),f"{100*L/len(R):.1f}",f"{100*sum(num(r['NETINC']) for r in R)/a:.2f}",fy[y],'|',len(o),f"{100*sum(num(r['NETINC'])<0 for r in o)/len(o):.1f}")
# de novo: first seen at age 0/1, assets<200M, has loans
S=collections.defaultdict(dict)
for y in D:
    for r in D[y]: S[(r['CERT'])][y]=r
def coh(a,b):
    out=[]
    for c,v in S.items():
        y0=min(v);r=v[y0];o=oy(r)
        if a<=o<=b and y0-o<=1 and y0>=1993-0 and num(r['ASSET'])<200000 and any(num(x['LNLSNET'])>0 for x in v.values()) and num(r['ASSET'])>0: out.append((c,o,v))
    return out
for a,b in((1993,2001),(2002,2005),(2006,2008),(2017,2024)):
    C=coh(a,b);print('\ncohort',a,b,'n',len(C))
    print(' failed within 10y',sum(1 for c,o,v in C if c in fail and fail[c]-o<=10),' ever',sum(c in fail for c,o,v in C))
    for age in range(0,13):
        X=[v[o+age] for c,o,v in C if o+age in v]
        if len(X)<5: continue
        n=[num(x['NETINC']) for x in X];A=[num(x['ASSET']) for x in X]
        print(' age',age,'n',len(X),'reach?',sum(1 for c,o,v in C if o+age<=2025),'lost%',round(100*sum(z<0 for z in n)/len(n)),'med NI k',s.median(n),'med assets k',s.median(A),'med ROA',round(s.median(100*num(x['NETINC'])/max(1,num(x['ASSET'])) for x in X),2),'eff cost/assets',round(s.median(100*num(x['NONIX'])/max(1,num(x['ASSET'])) for x in X),2))
    # cumulative loss trough
    tr=[]
    be=[]
    for c,o,v in C:
        cum=0;m=0;b=None
        for y in sorted(v):
            z=num(v[y]['NETINC']);cum+=z;m=min(m,cum)
            if z>0 and b is None:b=y-o
        tr.append(m);
        if b is not None: be.append(b)
    q=s.quantiles(tr,n=4);print(' deepest cumulative loss k quartiles',q,' first profit age median',s.median(be),'never',len(C)-len(be))
