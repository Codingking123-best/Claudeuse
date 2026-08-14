def compress(src):
    """LC_LZ2 compressor: byte-fill / word-fill / increasing / direct-copy."""
    out=bytearray(); n=len(src); i=0; lit=bytearray()
    def emit(cmd,length,payload):
        if length<=32:
            out.append((cmd<<5)|(length-1))
        else:
            v=length-1
            out.append(0xE0|(cmd<<2)|((v>>8)&3)); out.append(v&0xFF)
        out.extend(payload)
    def flush():
        nonlocal lit
        while lit:
            take=min(len(lit),1024)
            emit(0,take,lit[:take]); lit=lit[take:]
    while i<n:
        b=src[i]
        # byte fill
        r=1
        while i+r<n and src[i+r]==b and r<1024: r+=1
        # word fill
        w=0
        if i+1<n:
            while i+w<n and src[i+w]==src[i+(w&1)] and w<1024: w+=1
        # increasing fill
        i2=1
        while i+i2<n and src[i+i2]==((b+i2)&0xFF) and i2<1024: i2+=1
        best=max((r,1),(w,2),(i2,3),key=lambda t:t[0])
        length,cmd=best
        if length>=4 or (length>=3 and cmd==1):
            flush()
            if cmd==1: emit(1,length,bytes([b]))
            elif cmd==2: emit(2,length,bytes([src[i],src[i+1]]))
            else: emit(3,length,bytes([b]))
            i+=length
        else:
            lit.append(b); i+=1
    flush()
    out.append(0xFF)
    return bytes(out)
