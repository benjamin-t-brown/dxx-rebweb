const fs=require('fs');const b=fs.readFileSync('d1/d1x-rebirth-win/DESCENT.PIG');const end=523190-3600;
for(let q=4;q+4<end;q++){const n=b.readInt32LE(q);if(n<15||n>60)continue;let good=0;for(let i=0;i<n;i++){const o=q+4+i*16;if(o+16>end)break;const vc=b.readInt32LE(o),sz=b.readInt32LE(o+8);if(vc>=-1&&vc<100&&sz>=0&&sz<0x200000)good++;}
 if(good>=n-1){const o=q+4;console.log('cand',q,n,good,[0,1,2,3].map(i=>[0,4,8,12].map(k=>b.readInt32LE(o+i*16+k)).join('/')).join(' | '));}}
