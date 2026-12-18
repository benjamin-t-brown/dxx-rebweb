const fs=require('fs');const b=fs.readFileSync('d1/d1x-rebirth-win/DESCENT.PIG');
const names=JSON.parse(fs.readFileSync('d1names.json'));
const nt=b.readInt32LE(4);const base=8+nt*2;
for(let S=14;S<=40;S++){const q=base+nt*S;const ns=b.readInt32LE(q);if(ns<=0||ns>300)continue;const q2=q+4+ns*2;const nv=b.readInt32LE(q2);if(nv>40&&nv<200)console.log('S',S,'ns',ns,'nv',nv,'vstart',q2+4);}
