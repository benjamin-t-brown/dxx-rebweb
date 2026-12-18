const fs=require('fs');const b=fs.readFileSync('d1/d1x-rebirth-win/DESCENT.PIG');
for(const R of [80,82,84,86]){for(let q=4;q<61282;q++){const n=b.readInt32LE(q);if(n<30||n>150)continue;let good=0;for(let i=0;i<n;i++){const o=q+4+i*R;if(o+R>b.length)break;const nf=b.readInt32LE(o+4);const pt=b.readInt32LE(o);if(nf>=0&&nf<=30&&pt>=0&&pt<0x100000)good++;}
if(good>=n-1)console.log(R,q,n,good);}}
