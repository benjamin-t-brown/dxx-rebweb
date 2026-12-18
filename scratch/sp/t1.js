const fs=require('fs');
const pig=fs.readFileSync('d1/d1x-rebirth-win/DESCENT.PIG');
const start=pig.readInt32LE(0);console.log('start',start,'size',pig.length);
const nb=pig.readInt32LE(start),ns=pig.readInt32LE(start+4);console.log(nb,ns);
const names=[];for(let i=0;i<nb;i++){const o=start+8+i*17;names.push(pig.toString('latin1',o,o+8).replace(/\0.*/,'')+'#'+(pig[o+8]&63));}
const xl=[];for(let i=0;i<1800;i++)xl.push(pig.readInt16LE(start-3600+i*2));
console.log('xlat sample',xl.slice(0,12));
// find powerup table scan in pig[4..start-3600]
const b=pig;const end=start-3600;
// textures first: D1 bm_read_all: ntex int, bitmap_index n*2, tmap_info n*(26?)
let p=4;const nt=b.readInt32LE(p);console.log('ntex',nt);
for(let q=4;q+4<end;q++){const n=b.readInt32LE(q);if(n<20||n>40)continue;let good=0;for(let i=0;i<n;i++){const o=q+4+i*16;const vc=b.readInt32LE(o),sz=b.readInt32LE(o+8);if(vc>=-1&&vc<100&&sz>=0x8000&&sz<0x100000)good++;}
 if(good>=n-3)console.log('cand',q,n,good,[0,1,2].map(i=>[0,4,8,12].map(k=>b.readInt32LE(q+4+i*16+k)).join('/')).join(' | '));}
fs.writeFileSync('d1names.json',JSON.stringify(names));
