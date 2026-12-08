import colorsys, numpy as np
from PIL import Image, ImageFilter
im=Image.open('scratch/icons/d2x-rebirth-128.png').convert('RGBA')
a=np.asarray(im).astype(float)/255
rgb=a[...,:3];al=a[...,3]
H,W=al.shape
hsv=np.array([[colorsys.rgb_to_hsv(*rgb[y,x]) for x in range(W)] for y in range(H)])
h,s,v=hsv[...,0],hsv[...,1],hsv[...,2]
blue=(s>0.45)&(h>0.5)&(h<0.75)&(v>0.15)
ys,xs=np.nonzero(blue)
cy,cx=ys.mean(),xs.mean();r=np.sqrt(blue.sum()/np.pi)
print(cx,cy,r,xs.min(),xs.max(),ys.min(),ys.max())

# Recolour D2 art: white texture -> 3FC778 green, royal blue sphere -> teal toward 3FC778.
yy,xx=np.mgrid[0:H,0:W]
dist=np.hypot(xx-cx,yy-cy)
sphere=dist<=r+2
base=np.array([0x82,0x70,0x94])/255
lum=rgb@np.array([0.299,0.587,0.114])
bg=(~sphere)&(v>0.25)
lo,hi=np.percentile(lum[bg],[5,95])
med=np.percentile(lum[bg],60)
t=np.clip(np.where(lum<med,0.5*(lum-lo)/(med-lo),0.5+0.5*(lum-med)/(hi-med)),0,1)
dark=base*0.45; light=base*0.55+0.45
out=rgb.copy()
t=0.5+(t-0.5)*0.45  # pull the purples closer together
tt=t[...,None]
mapped=np.where(tt<0.5,dark+(base-dark)*(tt/0.5),base+(light-base)*((tt-0.5)/0.5))
# keep darker edge pixels blending to the frame
w=np.clip((v-0.25)/0.2,0,1)[...,None]
out[bg]=(mapped*w+rgb*(1-w))[bg]
TARGET_H=0.48  # teal-green (about 162deg)
sh=sphere&(s>0.12)
nh=np.where(sh,TARGET_H+(h-0.62)*0.35,h)
for y,x in zip(*np.nonzero(sh)):
    out[y,x]=colorsys.hsv_to_rgb(nh[y,x]%1,min(1,s[y,x]*1.0),v[y,x])
res=np.dstack([out,al])
Image.fromarray((np.clip(res,0,1)*255).astype('uint8'),'RGBA').save('scratch/icons/dxx-web-128.png')
Image.open('scratch/icons/dxx-web-128.png').resize((512,512),Image.NEAREST).save('scratch/icons/preview-512.png')
