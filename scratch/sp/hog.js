const fs=require('fs');
for(const f of ['C:/Games/d2x-rebirth/DESCENT2.HOG','d1/d1x-rebirth-win/DESCENT.HOG']){
const fd=fs.openSync(f,'r');const st=fs.fstatSync(fd);let pos=3,n=0;const h=Buffer.alloc(17);
console.log(f,st.size);
while(pos+17<=st.size){fs.readSync(fd,h,0,17,pos);const name=h.toString('latin1',0,13).replace(/\0.*/,'');const len=h.readInt32LE(13);n++;
 if(/\.256$/i.test(name))console.log('pal',name,pos+17,len,'entry#',n);pos+=17+len;}
console.log('entries',n);}
