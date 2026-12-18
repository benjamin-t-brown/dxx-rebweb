const fs=require('fs'),zlib=require('zlib');
const {powerupIcons}=require('../../rebweb-editor/web/sprite_icons.js');
function png(w,h,rgba){const crc=(()=>{const t=[];for(let n=0;n<256;n++){let c=n;for(let k=0;k<8;k++)c=c&1?0xedb88320^(c>>>1):c>>>1;t[n]=c>>>0;}return b=>{let c=~0;for(const x of b)c=t[(c^x)&255]^(c>>>8);return ~c>>>0;};})();
 const chunk=(t,d)=>{const l=Buffer.alloc(4);l.writeUInt32BE(d.length);const td=Buffer.concat([Buffer.from(t),d]);const c=Buffer.alloc(4);c.writeUInt32BE(crc(td));return Buffer.concat([l,td,c]);};
 const ih=Buffer.alloc(13);ih.writeUInt32BE(w,0);ih.writeUInt32BE(h,4);ih[8]=8;ih[9]=6;
 const raw=Buffer.alloc((w*4+1)*h);for(let y=0;y<h;y++){raw[y*(w*4+1)]=0;Buffer.from(rgba.buffer,y*w*4,w*4).copy(raw,y*(w*4+1)+1);}
 return Buffer.concat([Buffer.from([137,80,78,71,13,10,26,10]),chunk('IHDR',ih),chunk('IDAT',zlib.deflateSync(raw)),chunk('IEND',Buffer.alloc(0))]);}
for(const [game,files] of [['d2',{hog:'C:/Games/d2x-rebirth/DESCENT2.HOG',pig:'C:/Games/d2x-rebirth/GROUPA.PIG',ham:'C:/Games/d2x-rebirth/DESCENT2.HAM'}],['d1',{hog:'d1/d1x-rebirth-win/DESCENT.HOG',pig:'d1/d1x-rebirth-win/DESCENT.PIG'}]]){
 const f={};for(const k in files)f[k]=new Uint8Array(fs.readFileSync(files[k]));
 const icons=powerupIcons(game,f);const ids=Object.keys(icons);console.log(game,ids.length,ids.join(','));
 const cell=64,cols=8,rows=Math.ceil(48/cols);const W=cols*cell,H=rows*cell;const out=new Uint8ClampedArray(W*H*4);
 for(let i=0;i<W*H;i++){out[i*4]=40;out[i*4+1]=40;out[i*4+2]=60;out[i*4+3]=255;}
 for(const id of ids){const {width,height,rgba}=icons[id];const cx=(id%cols)*cell,cy=Math.floor(id/cols)*cell;
  for(let y=0;y<Math.min(height,cell);y++)for(let x=0;x<Math.min(width,cell);x++){const s=(y*width+x)*4;if(rgba[s+3])for(let c=0;c<4;c++)out[((cy+y)*W+cx+x)*4+c]=rgba[s+c];}}
 fs.writeFileSync(`sheet_${game}.png`,png(W,H,out));}
