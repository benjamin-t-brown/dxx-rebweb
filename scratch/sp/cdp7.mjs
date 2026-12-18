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
const ev=async expr=>{const r=await send('Runtime.evaluate',{expression:expr,awaitPromise:true,returnByValue:true});return r.result.result?.value??JSON.stringify(r.result.exceptionDetails?.exception?.description||r.result);};
console.log(await ev(`(async()=>{
 window.confirm=()=>true; const $=i=>document.getElementById(i), w=ms=>new Promise(r=>setTimeout(r,ms));
 try{
 $('new-d1').click(); await w(600);
 const t=$('object-type'); const info={opts:t.options.length,val:t.value};
 t.value='7:20'; info.val2=t.value;
 $('add-object').click(); await w(1200);
 info.msg=$('message').textContent; info.rows=[...document.querySelectorAll('#cube-object-list li')].map(l=>l.textContent);
 const p=document.querySelector('#cube-object-list .picker'); p.click(); await w(200); info.opts=[...document.querySelectorAll('.picker-list [role=option]')].map(o=>o.textContent).join(','); const opt=[...document.querySelectorAll('.picker-list [role=option]')].find(o=>o.textContent==='Missile'); if(!opt) return JSON.stringify(info); opt.click(); await w(400); info.after=document.querySelector('#cube-object-list .picker').querySelector('.label').textContent; info.msg2=$('message').textContent;
 return JSON.stringify(info);}catch(e){return 'ERR '+e.stack}})()`));
ws.close();ch.kill();
