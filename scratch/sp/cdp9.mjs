import {spawn} from 'node:child_process';import fs from 'node:fs';import os from 'node:os';import path from 'node:path';
const CHROME='C:/Program Files/Google/Chrome/Application/chrome.exe';
const dir=fs.mkdtempSync(path.join(os.tmpdir(),'cdp-'));
const port=9333;
const ch=spawn(CHROME,['--headless=new','--mute-audio','--no-first-run','--remote-debugging-port='+port,'--remote-debugging-address=127.0.0.1','--user-data-dir='+dir,'--window-size=1400,900','about:blank'],{stdio:'ignore'});
const wait=ms=>new Promise(r=>setTimeout(r,ms));
let targets;for(let i=0;i<50;i++){try{targets=await (await fetch(`http://127.0.0.1:${port}/json`)).json();if(targets.find(t=>t.type==='page'))break;}catch{}await wait(200);}
const page=targets.find(t=>t.type==='page');
const ws=new WebSocket(page.webSocketDebuggerUrl);await new Promise(r=>ws.onopen=r);
let id=0;const pend=new Map();ws.onmessage=e=>{const m=JSON.parse(e.data);if(m.id&&pend.has(m.id)){pend.get(m.id)(m);pend.delete(m.id);}else if(m.method==='Runtime.exceptionThrown')console.log('EXC',JSON.stringify(m.params.exceptionDetails.exception?.description||m.params.exceptionDetails.text));else if(m.method==='Runtime.consoleAPICalled')console.log('LOG',m.params.args.map(a=>a.value).join(' '));};
const send=(method,params={})=>new Promise(r=>{const i=++id;pend.set(i,r);ws.send(JSON.stringify({id:i,method,params}));});
await send('Runtime.enable');await send('Page.enable');
await send('Page.addScriptToEvaluateOnNewDocument',{source:'Element.prototype.requestPointerLock=()=>{};Element.prototype.requestFullscreen=()=>Promise.resolve();'});
await send('Page.navigate',{url:'http://127.0.0.1:8081/'});await wait(2500);
const ev=async expr=>{const r=await send('Runtime.evaluate',{expression:expr,awaitPromise:true,returnByValue:true});return r.result.result?.value??JSON.stringify(r.result);};
console.log(await ev(`(async()=>{
 const $=i=>document.getElementById(i), w=ms=>new Promise(r=>setTimeout(r,ms));
 window.confirm=()=>true;
 $('maps').click(); await w(1000);
 const rows=[...document.querySelectorAll('#map-list li')].map(li=>li.textContent);
 const open=[...document.querySelectorAll('#map-list li')].find(li=>li.textContent.includes('phatcat2'))?.querySelector('button');
 open.click(); await w(3000);
 return JSON.stringify({rows, msg:$('message').textContent, stats:$('stats').textContent});})()`));
console.log(await ev(`(async()=>{
 const w=ms=>new Promise(r=>setTimeout(r,ms));
 document.querySelector('[data-mode=object]').click();
 const c=document.getElementById('viewport');const r=c.getBoundingClientRect();
 for(let gy=.15;gy<.9;gy+=.05)for(let gx=.15;gx<.9;gx+=.05){
  for(const t of ['pointerdown','pointerup']) c.dispatchEvent(new PointerEvent(t,{clientX:r.left+r.width*gx,clientY:r.top+r.height*gy,button:0,buttons:t==='pointerdown'?1:0,pointerId:1,bubbles:true}));
  await w(40);
  if(document.querySelector('#cube-object-list .picker')) return JSON.stringify({found:[gx,gy],info:document.getElementById('selection-info').textContent,rows:[...document.querySelectorAll('#cube-object-list li')].map(l=>l.textContent.trim())});
 }
 return 'none';})()`));
console.log(await ev(`(async()=>{
 const w=ms=>new Promise(r=>setTimeout(r,ms));
 document.querySelector('[data-mode=cube]').click(); await w(300);
 const c=document.getElementById('viewport');const r=c.getBoundingClientRect();
 for(const t of ['pointerdown','pointerup']) c.dispatchEvent(new PointerEvent(t,{clientX:r.left+r.width*.45,clientY:r.top+r.height*.5,button:0,buttons:t==='pointerdown'?1:0,pointerId:1,bubbles:true}));
 await w(300);
 const info=document.getElementById('selection-info').textContent;
 const p=document.querySelector('#cube-object-list .picker'); if(!p) return 'no picker: '+info;
 const before=p.querySelector('.label').textContent;
 p.click();await w(200);
 const opt=[...document.querySelectorAll('.picker-list [role=option]')].find(o=>o.textContent.startsWith('Concussion'));
 opt.click();await w(400);
 const p2=document.querySelector('#cube-object-list .picker');
 return JSON.stringify({info,before,after:p2.querySelector('.label').textContent,mode:document.querySelector('[data-mode][aria-pressed=true]').dataset.mode,msg:document.getElementById('message').textContent});})()`));
ws.close();ch.kill();
