const http=require('http'),fs=require('fs'),path=require('path'),os=require('os'),{spawn,execSync}=require('child_process');
const mac=process.platform==='darwin';
const browsers=mac?{chrome:'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',edge:'/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge'}
 :{chrome:'C:/Program Files/Google/Chrome/Application/chrome.exe',edge:'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'};
const wait=(ms)=>new Promise(r=>setTimeout(r,ms)); const t0=Date.now(); const log=(...a)=>console.log(((Date.now()-t0)/1000).toFixed(1),...a);
http.createServer((q,r)=>{ if(q.method==='POST'){let b='';q.on('data',d=>b+=d);q.on('end',()=>{log('  page',b);r.end();});return;} r.setHeader('content-type','text/html');r.end(fs.readFileSync(path.join(__dirname,'page.html'))); }).listen(9911,'127.0.0.1',async()=>{
 for(const [n,exe] of Object.entries(browsers)){ if(!fs.existsSync(exe)){log(n,'not here');continue;}
  const prof=fs.mkdtempSync(path.join(os.tmpdir(),'spike-'));
  const open=(s,...x)=>{const p=spawn(exe,[`--app=http://127.0.0.1:9911/?s=${s}`,`--user-data-dir=${prof}`,'--no-first-run','--no-default-browser-check',...x],{stdio:'ignore'});p.on('exit',(c,g)=>log('  exit',s,c,g));return p;};
  const count=(p,w)=>{ if(mac){ try{ log('  '+w+'\n'+execSync(`python3 '${path.join(__dirname,'mac.py')}' ${p.pid}`)); }catch(e){log(String(e))} } };
  const end=async(p)=>{ if(p.exitCode===null){ if(mac)p.kill('SIGTERM'); else try{execSync(`taskkill /PID ${p.pid}`)}catch(e){log('taskkill',String(e).slice(0,100))} } await wait(4000); log('  ended?',p.exitCode,p.signalCode); if(p.exitCode===null&&!p.signalCode)p.kill('SIGKILL'); await wait(1000); };
  log('==',n); let p=open('leave','--start-fullscreen'); await wait(16000); count(p,'open'); log('  command',mac?String(execSync(`ps -ww -o stat=,command= -p ${p.pid}`)).slice(0,300):''); await end(p);
  log('reopened in a window'); p=open('again'); await wait(8000);
  log('second start, full screen, same profile'); open('second','--start-fullscreen'); await wait(9000); await end(p);
  log('closed by itself'); p=open('close'); await wait(16000); count(p,'after the window closed'); await end(p);
 } process.exit(0); });
