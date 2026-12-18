const fs=require('fs');
const b=fs.readFileSync(process.argv[2]);
let d2=b.toString('latin1',0,4)==='PPIG';
let count,pos;
if(d2){count=b.readInt32LE(8);pos=12;} else {count=b.readInt32LE(0);pos=4;}
const hs=d2?18:17;
const out=[];
for(let i=0;i<count;i++){const o=pos+i*hs;const name=b.toString('latin1',o,o+8).replace(/\0.*/,'');
const df=b[o+8];let w=b[o+9],h=b[o+10];let fl,off;
if(d2){const x=b[o+11];w|=(x&15)<<8;h|=(x>>4)<<8;fl=b[o+12];off=b.readInt32LE(o+14);}else{fl=b[o+11];off=b.readInt32LE(o+13);}
out.push([i,name,df&63,df&64?'abm':'',w,h,fl,off].join(' '));}
console.log(count, pos+count*hs);
console.log(out.join('\n'));
