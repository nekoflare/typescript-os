import sys
def load(n):
    L=open(n+'.txt').read().split('\n')
    w,h,x,y=map(int,L[0].split())
    return [[int(v,16) for v in L[1+j].split()] for j in range(h)]
def show(img,x0,y0,w,h,fmt=lambda c:'%02x'%((c>>16)&255) ):
    for j in range(y0,y0+h):
        print('%3d '%j+' '.join(fmt(img[j][i]) for i in range(x0,x0+w)))
