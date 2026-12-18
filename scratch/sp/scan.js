const fs=require('fs');
function scan(b,start,end,nvc){
 const hits=[];
 for(let p=start;p+4<end;p+=1){
  const n=b.readInt32LE(p); if(n<20||n>80) continue;
  if(p+4+n*16>end) continue;
  let ok=true;const rows=[];
  for(let i=0;i<n;i++){const o=p+4+i*16;const v=b.readInt32LE(o),s=b.readInt32LE(o+8),sz=b.readInt32LE(o+8);
   const vc=b.readInt32LE(o), hit=b.readInt32LE(o+4), size=b.readInt32LE(o+8), light=b.readInt32LE(o+12);
   if(vc<-1||vc>=nvc||size<0x4000||size>0x100000||light<0||light>0x10000||hit<-1||hit>300){ if(vc!==-1){ok=false;break;}}
   rows.push(vc);}
  if(ok) hits.push([p,n,rows.slice(0,10).join(',')]);
 }
 return hits;
}
const b=fs.readFileSync('C:/Games/d2x-rebirth/DESCENT2.HAM');
console.log(b.toString('latin1',0,4), b.readInt32LE(4));
let p=8;
const nt=b.readInt32LE(p);p+=4+nt*2+nt*20; // textures(bitmap_index 2B) + tmap_info(20)
const ns=b.readInt32LE(p);p+=4+ns*2;
const nv=b.readInt32LE(p);console.log('tex',nt,'snd',ns,'vclips',nv);
const vstart=p+4+nv*82;
console.log(scan(b,vstart,b.length,nv));
for(let q=vstart;q+4<b.length;q++){const n=b.readInt32LE(q);if(n<40||n>60)continue;
 let good=0;for(let i=0;i<n&&q+4+i*16+16<=b.length;i++){const o=q+4+i*16;const vc=b.readInt32LE(o);if(vc>=-1&&vc<nv)good++;}
 if(good>=n-2){const o=q+4;console.log(q,n,good,[0,1,2].map(i=>[0,4,8,12].map(k=>b.readInt32LE(o+i*16+k)).join('/')).join(' | '));}}
