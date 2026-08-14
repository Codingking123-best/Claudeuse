import ctypes as C, numpy as np, os
from PIL import Image
CORE='/usr/lib/x86_64-linux-gnu/libretro/snes9x_libretro.so'
E_GET_CAN_DUPE=3; E_SET_PIXEL_FORMAT=10; E_GET_SYSDIR=9; E_GET_SAVEDIR=31; E_GET_VARIABLE=15
class GameInfo(C.Structure):
    _fields_=[('path',C.c_char_p),('data',C.c_void_p),('size',C.c_size_t),('meta',C.c_char_p)]
class Emu:
    def __init__(self, rom_path):
        self.lib=C.CDLL(CORE)
        self.frame=None; self.w=self.h=0; self.pixfmt=0
        self._sysdir=C.c_char_p(b'/tmp')
        self.buttons={}
        ENV=C.CFUNCTYPE(C.c_bool,C.c_uint,C.c_void_p)
        VID=C.CFUNCTYPE(None,C.c_void_p,C.c_uint,C.c_uint,C.c_size_t)
        AUD=C.CFUNCTYPE(None,C.c_int16,C.c_int16)
        AUDB=C.CFUNCTYPE(C.c_size_t,C.POINTER(C.c_int16),C.c_size_t)
        POLL=C.CFUNCTYPE(None)
        INP=C.CFUNCTYPE(C.c_int16,C.c_uint,C.c_uint,C.c_uint,C.c_uint)
        def env(cmd,data):
            if cmd==E_SET_PIXEL_FORMAT:
                self.pixfmt=C.cast(data,C.POINTER(C.c_int))[0]
                return True
            if cmd==E_GET_CAN_DUPE:
                C.cast(data,C.POINTER(C.c_bool))[0]=True; return True
            if cmd in (E_GET_SYSDIR,E_GET_SAVEDIR):
                C.cast(data,C.POINTER(C.c_char_p))[0]=self._sysdir; return True
            if os.environ.get('LRDEBUG'): print('env cmd',cmd)
            return False
        def vid(data,w,h,pitch):
            if not data: return
            self.w,self.h=w,h
            buf=C.string_at(data,pitch*h)
            if self.pixfmt==1:
                arr=np.frombuffer(buf,np.uint8).reshape(h,pitch//4,4)[:, :w, :3]
                self.frame=arr[:,:,::-1].copy()
            elif self.pixfmt==2:
                a=np.frombuffer(buf,np.uint16).reshape(h,pitch//2)[:, :w]
                r=((a>>11)&31)*255//31; g=((a>>5)&63)*255//63; b=(a&31)*255//31
                self.frame=np.stack([r,g,b],-1).astype(np.uint8)
            else:
                a=np.frombuffer(buf,np.uint16).reshape(h,pitch//2)[:, :w]
                r=((a>>10)&31)*255//31; g=((a>>5)&31)*255//31; b=(a&31)*255//31
                self.frame=np.stack([r,g,b],-1).astype(np.uint8)
        def inp(port,dev,idx,bid):
            return 1 if (port==0 and self.buttons.get(bid,0)) else 0
        self._cbs=[ENV(env),VID(vid),AUD(lambda a,b:None),AUDB(lambda p,n:n),POLL(lambda:None),INP(inp)]
        self.lib.retro_set_environment(self._cbs[0])
        self.lib.retro_set_video_refresh(self._cbs[1])
        self.lib.retro_set_audio_sample(self._cbs[2])
        self.lib.retro_set_audio_sample_batch(self._cbs[3])
        self.lib.retro_set_input_poll(self._cbs[4])
        self.lib.retro_set_input_state(self._cbs[5])
        self.lib.retro_init()
        data=open(rom_path,'rb').read()
        self._rom=C.create_string_buffer(data,len(data))
        gi=GameInfo(rom_path.encode(),C.cast(self._rom,C.c_void_p),len(data),None)
        self.lib.retro_load_game.restype=C.c_bool
        self.lib.retro_load_game.argtypes=[C.POINTER(GameInfo)]
        self.lib.retro_get_memory_data.restype=C.c_void_p
        self.lib.retro_get_memory_size.restype=C.c_size_t
        if not self.lib.retro_load_game(C.byref(gi)):
            raise RuntimeError('retro_load_game failed')
    def run(self,n=1,press=None):
        for _ in range(n):
            self.buttons=dict(press or {})
            self.lib.retro_run()
    def png(self,path):
        Image.fromarray(self.frame).resize((self.w*2,self.h*2),Image.NEAREST).save(path)
    def poke(self, off, data):
        p=self.lib.retro_get_memory_data(2)
        C.memmove(C.c_void_p(p+off), data, len(data))
    def wram(self):
        p=self.lib.retro_get_memory_data(2); n=self.lib.retro_get_memory_size(2)
        return np.frombuffer(C.string_at(p,n),np.uint8)
B={'B':0,'Y':1,'SELECT':2,'START':3,'UP':4,'DOWN':5,'LEFT':6,'RIGHT':7,'A':8,'X':9,'L':10,'R':11}
