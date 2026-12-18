const fs=require('fs');
const pig=fs.readFileSync('C:/Games/d2x-rebirth/GROUPA.PIG');
const names=[];{const c=pig.readInt32LE(8);for(let i=0;i<c;i++){const o=12+i*18;names.push(pig.toString('latin1',o,o+8).replace(/\0.*/,'')+'#'+(pig[o+8]&63));}}
const b=fs.readFileSync('C:/Games/d2x-rebirth/DESCENT2.HAM');
let p=8;const nt=b.readInt32LE(p);p+=4+nt*22;const ns=b.readInt32LE(p);p+=4+ns*2;const nv=b.readInt32LE(p);const vb=p+4;
const T=98008;
for(let id=0;id<48;id++){const vc=b.readInt32LE(T+4+id*16);if(vc<0){console.log(id,'none');continue;}
 const o=vb+vc*82;const nf=b.readInt32LE(o+4);const f0=b.readUInt16LE(o+18);console.log(id,'vc',vc,'frames',nf,'f0',f0,names[f0],names[f0-1]);}
