import json,urllib.request,urllib.parse,time
from concurrent.futures import ThreadPoolExecutor
F='CERT,NAME,ESTYMD,ASSET,NETINC,NONIX,NIMY,ROA,EQTOT,EQ,DEP,LNLSNET,NUMEMP,INTINC,EINTEXP,NONII,ELNATR,NTLNLS,SPECGRP,STALP'
def one(a):
    y,o=a
    q=urllib.parse.urlencode({'filters':f'REPDTE:{y}1231','fields':F,'limit':10000,'offset':o,'sort_by':'CERT','sort_order':'ASC'})
    for t in range(4):
        try:
            d=json.load(urllib.request.urlopen('https://api.fdic.gov/banks/financials?'+q,timeout=100));return y,d['meta']['total'],[r['data'] for r in d['data']]
        except Exception as e: err=e;time.sleep(3)
    return y,str(err),[]
jobs=[(y,o) for y in range(1992,2026) for o in ((0,10000) if y<2001 else (0,))]
out={}
with ThreadPoolExecutor(4) as ex:
    for y,t,r in ex.map(one,jobs): out.setdefault(y,[]).extend(r); print(y,t,len(r),flush=True)
json.dump(out,open('fdic_all.json','w'))
f=[];o=0
while True:
    d=json.load(urllib.request.urlopen('https://api.fdic.gov/banks/failures?'+urllib.parse.urlencode({'fields':'CERT,NAME,FAILDATE,RESTYPE,QBFASSET','limit':10000,'offset':o}),timeout=60)); f+= [r['data'] for r in d['data']]
    if len(d['data'])<10000: break
    o+=10000
json.dump(f,open('failures.json','w'));print('failures',len(f))
