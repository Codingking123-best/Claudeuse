import numpy as np
orig=np.frombuffer(open('../rom/Super Mario World (USA).sfc','rb').read(),np.uint8)
new=np.frombuffer(open('smw_luigi.sfc','rb').read(),np.uint8)
o=np.zeros(len(new),np.uint8); o[:len(orig)]=orig
diff=(o!=new).astype(np.int8)
# merge runs separated by <=8 equal bytes
idx=np.flatnonzero(diff)
out=bytearray(b'PATCH'); runs=[]
if len(idx):
    s=idx[0]; p=idx[0]
    for k in idx[1:]:
        if k-p<=8: p=k; continue
        runs.append((s,p+1)); s=k; p=k
    runs.append((s,p+1))
for a,b in runs:
    while b-a>0xFFFF:
        out+=bytes([(a>>16)&0xFF,(a>>8)&0xFF,a&0xFF,0xFF,0xFF])+new[a:a+0xFFFF].tobytes(); a+=0xFFFF
    n=b-a
    out+=bytes([(a>>16)&0xFF,(a>>8)&0xFF,a&0xFF,(n>>8)&0xFF,n&0xFF])+new[a:b].tobytes()
out+=b'EOF'
open('smw_luigi.ips','wb').write(bytes(out))
print("IPS:",len(out),"bytes,",len(runs),"records")
