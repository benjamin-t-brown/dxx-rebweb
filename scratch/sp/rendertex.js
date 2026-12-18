const fs=require('fs'),zlib=require('zlib');
const pigr=require('../../rebweb-editor/web/pig_reader.js');
function png(w,h,rgba){const crc=(()=>{const t=[];for(let n=0;n<256;n++){let c=n;for(let k=0;k<8;k++)c=c&1?0xedb88320^(c>>>1):c>>>1;t[n]=c>>>0;}return b=>{let c=~0;for(const x of b)c=t[(c^x)&255]^(c>>>8);return ~c>>>0;};})();
 const chunk=(t,d)=>{const l=Buffer.alloc(4);l.writeUInt32BE(d.length);const td=Buffer.concat([Buffer.from(t),d]);const c=Buffer.alloc(4);c.writeUInt32BE(crc(td));return Buffer.concat([l,td,c]);};
 const ih=Buffer.alloc(13);ih.writeUInt32BE(w,0);ih.writeUInt32BE(h,4);ih[8]=8;ih[9]=6;
 const raw=Buffer.alloc((w*4+1)*h);for(let y=0;y<h;y++){raw[y*(w*4+1)]=0;Buffer.from(rgba.buffer,y*w*4,w*4).copy(raw,y*(w*4+1)+1);}
 return Buffer.concat([Buffer.from([137,80,78,71,13,10,26,10]),chunk('IHDR',ih),chunk('IDAT',zlib.deflateSync(raw)),chunk('IEND',Buffer.alloc(0))]);}

for(const [game,files,pal] of [['d2',{hog:'C:/Games/d2x-rebirth/DESCENT2.HOG',pig:'C:/Games/d2x-rebirth/GROUPA.PIG',ham:'C:/Games/d2x-rebirth/DESCENT2.HAM'},'groupa.256'],['d1',{hog:'d1/d1x-rebirth-win/DESCENT.HOG',pig:'d1/d1x-rebirth-win/DESCENT.PIG'},'']]){
 const f={};for(const k in files)f[k]=new Uint8Array(fs.readFileSync(files[k]));
 const t=pigr.wallTextures(game,f,pal);console.log(game,t&&t.count);
 const n=Math.min(t.count,320),cols=20,rows=Math.ceil(n/cols),W=cols*32,H=rows*32;const out=new Uint8ClampedArray(W*H*4);
 for(let i=0;i<W*H;i++){out[i*4]=40;out[i*4+1]=0;out[i*4+2]=60;out[i*4+3]=255;}
 for(let i=0;i<n;i++){const L=new Uint8ClampedArray(t.rgba.buffer,i*64*64*4,64*64*4);
  for(let y=0;y<32;y++)for(let x=0;x<32;x++){const s=((y*2)*64+x*2)*4;if(L[s+3])for(let c=0;c<4;c++)out[((Math.floor(i/cols)*32+y)*W+(i%cols)*32+x)*4+c]=L[s+c];}}
 fs.writeFileSync('tex_'+game+'.png',png(W,H,out));}
