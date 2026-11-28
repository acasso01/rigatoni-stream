// Playback diagnostics: gateway slot handling for MAX_TRANSCODES=1, X-Ant-* headers, /health additions,
// probe wait / copy preference, and the browser-side ladder reasons, 429 retry and report scrubbing.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import {EventEmitter} from 'node:events';
import {PassThrough,Readable} from 'node:stream';
import {createGateway,GATEWAY_VERSION} from '../gateway/server.mjs';
import {sanitizeFfmpegError,createLiveTranscoder} from '../gateway/iptv.mjs';
const sleep=ms=>new Promise(r=>setTimeout(r,ms));

// ---- fake ffmpeg ----
const children=[];let ffmpegMode='ok';
const spawnFn=(cmd,args)=>{
  const c=new EventEmitter();c.args=args;c.stdout=new PassThrough();c.stderr=new PassThrough();c.killed=false;children.push(c);
  c.kill=()=>{if(c.killed)return;c.killed=true;clearInterval(c.timer);setImmediate(()=>c.emit('exit',null,'SIGKILL'))};
  if(ffmpegMode==='fail'){setTimeout(()=>{c.stderr.write('[hls] Opening http://127.0.0.1:8787/media/SESSIONX/TICKETY for reading\nhttp://127.0.0.1:8787/media/SESSIONX/TICKETY: Server returned 403 Forbidden (access denied)\n');c.killed=true;c.emit('exit',1,null)},30)}
  else if(ffmpegMode==='silent'){}
  else c.timer=setInterval(()=>c.stdout.write(Buffer.from('chunk')),30);
  return c;
};
const fake=(body,headers={},statusCode=200)=>({response:Object.assign(Readable.from([Buffer.from(body)]),{statusCode,headers})});
const upstream=async input=>{const url=new URL(input);
  if(url.pathname==='/player_api.php'){const a=url.searchParams.get('action');
    if(a==='get_live_categories')return{url,...fake(JSON.stringify([{category_id:'1',category_name:'News'}]))};
    if(a==='get_live_streams')return{url,...fake(JSON.stringify([7,8,9].map(i=>({stream_id:i,name:'CH '+i,category_id:'1'}))))};}
  return{url,...fake('#EXTM3U\n',{'content-type':'application/vnd.apple.mpegurl'})};
};
const vault=async(url,{headers})=>headers.Authorization!=='Bearer t'?new Response('{}',{status:401}):new Response(JSON.stringify({saved:true,server_url:'http://provider.example',username:'u',password:'p'}),{status:200});
let probeCodec='h264',probeDelay=0,probeFail=false,probes=0;
const probe=async()=>{probes++;await sleep(probeDelay);if(probeFail)throw Error('media_probe_timeout');return {streams:[{type:'video',codec:probeCodec,width:1920,height:1080,pixel_format:'yuv420p'},{type:'audio',codec:'aac',channels:2,sample_rate:48000}]}};
const ORIGIN='https://acasso01.github.io';
async function withGateway(opts,fn){
  const g=createGateway({supabaseUrl:'https://vault.invalid',publicKey:'k',fetchVault:vault,upstream,probe,spawnFn,maxTranscodes:1,transcodeWaitMs:400,...opts});
  await new Promise(r=>g.listen(0,'127.0.0.1',r));const root='http://127.0.0.1:'+g.address().port;
  try{await fn(root)}finally{g.close();g.closeAllConnections?.()}
}
const connect=async root=>{const r=await fetch(root+'/api/connect',{method:'POST',headers:{Authorization:'Bearer t'}});const j=await r.json();return {sid:j.iptv_session,key:id=>j.streams[id].split('/').at(-1)}};
const health=async root=>(await (await fetch(root+'/health')).json());
// Open a stream and read its first chunk; returns {res, reader, ctrl}.
async function openStream(url,headers={}){const ctrl=new AbortController();const res=await fetch(url,{signal:ctrl.signal,headers});let reader=null;if(res.ok){reader=res.body.getReader();await reader.read()}return {res,reader,ctrl}}

assert.equal(sanitizeFfmpegError('a\nhttp://127.0.0.1:8787/media/S/K: Server returned 403 Forbidden\n'),'<url>: Server returned 403 Forbidden');
assert.equal(sanitizeFfmpegError('Error opening /media/ABC/DEF now'),'Error opening /media/… now');

await withGateway({},async root=>{
  let h=await health(root);
  assert.equal(h.version,GATEWAY_VERSION);assert.deepEqual(h.transcodes,{max:1,active:0,waiting:0});assert.ok(h.features.includes('stream_preempt'));
  const {sid,key}=await connect(root);const base=root+'/iptv/stream/'+sid+'/';
  // A: first viewer gets the slot. Headers say copy (probed H.264), 1/1 in use, and are exposed to the page via CORS.
  const A=await openStream(base+key('7')+'?mode=fmp4&video=auto&cid=tabAAAA1',{Origin:ORIGIN});
  assert.equal(A.res.status,200);assert.equal(A.res.headers.get('x-ant-video'),'copy');assert.equal(A.res.headers.get('x-ant-video-reason'),'h264');
  assert.equal(A.res.headers.get('x-ant-source-codec'),'h264');assert.equal(A.res.headers.get('x-ant-transcodes'),'1/1');assert.equal(A.res.headers.get('x-ant-gateway'),GATEWAY_VERSION);
  assert.match(A.res.headers.get('access-control-expose-headers'),/X-Ant-Video/);
  h=await health(root);assert.equal(h.transcodes.active,1);
  // B: another tab while the only slot is busy → waits, then a clear 429 JSON with Retry-After.
  const t0=Date.now();const B=await fetch(base+key('8')+'?mode=fmp4&cid=tabBBBB2');
  assert.equal(B.status,429);assert.ok(Date.now()-t0>=350,'waited for the slot first');assert.equal(B.headers.get('retry-after'),'2');
  assert.deepEqual(await B.json(),{error:'transcoder_busy',max:1,active:1,retry_after:2});
  // C: the SAME tab starts a new channel (or engine retry) → replaces its own old stream instead of 429.
  const killedBefore=children.filter(c=>c.killed).length;
  const C=await openStream(base+key('9')+'?mode=fmp4&cid=tabAAAA1');
  assert.equal(C.res.status,200);assert.equal(C.res.headers.get('x-ant-replaced'),'1');assert.ok(children.filter(c=>c.killed).length>killedBefore,'old ffmpeg killed');
  const old=await A.reader.read().then(r=>r.done?'done':'more').catch(()=>'error');
  let tries=0;while(old==='more'&&tries++<5){const r=await A.reader.read().catch(()=>({done:true}));if(r.done)break}
  // MPEG-TS for the same tab also replaces (ts copy header).
  const T=await openStream(base+key('7')+'?mode=ts&cid=tabAAAA1');assert.equal(T.res.status,200);assert.equal(T.res.headers.get('x-ant-video-reason'),'ts-copy');
  // Viewer leaves → slot is released promptly.
  T.ctrl.abort();for(let i=0;i<40&&(await health(root)).transcodes.active;i++)await sleep(25);
  assert.equal((await health(root)).transcodes.active,0,'slot released on disconnect');
  // Close race: an older page (no cid) aborts and a new request lands before the close is processed → still 200.
  const D=await openStream(base+key('8')+'?mode=fmp4');D.ctrl.abort();
  const E=await openStream(base+key('9')+'?mode=fmp4&cid=tabEEEE5');assert.equal(E.res.status,200,'waits out the old stream close instead of 429');E.ctrl.abort();
  await sleep(100);
  // Old clients without cid: same session replaces its own stream.
  const F=await openStream(base+key('7')+'?mode=fmp4');const G=await openStream(base+key('8')+'?mode=fmp4');
  assert.equal(F.res.status,200);assert.equal(G.res.status,200);assert.equal(G.res.headers.get('x-ant-replaced'),'1');G.ctrl.abort();await sleep(100);
  // ffmpeg fails before any byte → JSON error with a scrubbed reason (no URLs, no tickets), not an empty 200.
  ffmpegMode='fail';const X=await fetch(base+key('7')+'?mode=fmp4&cid=tabXXXX9');ffmpegMode='ok';
  assert.equal(X.status,502);const xj=await X.json();assert.equal(xj.error,'transcoder_failed');assert.match(xj.detail,/403 Forbidden/);assert.ok(!/SESSIONX|TICKETY|127\.0\.0\.1/.test(xj.detail));
  await sleep(50);assert.equal((await health(root)).transcodes.active,0);
  console.log('PASS MAX_TRANSCODES=1: same-tab and same-session hand-over, wait-then-429 JSON with Retry-After, prompt release, close race, ffmpeg start errors as JSON, X-Ant-* headers exposed via CORS');
});

// Format check: wait for another check instead of transcoding; failed check copies (Pi 4 cannot transcode 1080p live).
await withGateway({},async root=>{
  const {sid,key}=await connect(root);const base=root+'/iptv/stream/'+sid+'/';
  probeDelay=300;
  const [s1,s2]=await Promise.all([openStream(base+key('7')+'?mode=fmp4&cid=probeAAA1'),(async()=>{await sleep(20);return fetch(base+key('8')+'?mode=fmp4&cid=probeBBB2')})()]);
  assert.equal(s1.res.headers.get('x-ant-video'),'copy');assert.equal(s1.res.headers.get('x-ant-video-reason'),'h264');
  assert.equal(s2.status,429,'second tab: slot busy (probe waited, not probe_busy→transcode)');assert.equal((await s2.json()).error,'transcoder_busy');
  s1.ctrl.abort();probeDelay=0;await sleep(80);
  probeFail=true;const pf=await openStream(base+key('9')+'?mode=fmp4&cid=probeCCC3');probeFail=false;
  assert.equal(pf.res.headers.get('x-ant-video'),'copy');assert.match(pf.res.headers.get('x-ant-video-reason'),/^probe-failed:media_probe_timeout/);pf.ctrl.abort();await sleep(80);
});
await withGateway({},async root=>{
  const {sid,key}=await connect(root);const base=root+'/iptv/stream/'+sid+'/';
  probeCodec='mpeg2video';const m=await openStream(base+key('7')+'?mode=fmp4&cid=codecAAA1');
  assert.equal(m.res.headers.get('x-ant-video'),'transcode');assert.equal(m.res.headers.get('x-ant-video-reason'),'codec-mpeg2video');
  assert.ok(children.at(-1).args.includes('libx264'));m.ctrl.abort();await sleep(80);
  probeCodec='hevc';const hv=await openStream(base+key('8')+'?mode=fmp4&hevc=1&cid=codecAAA1');assert.equal(hv.res.headers.get('x-ant-video'),'copy');assert.equal(hv.res.headers.get('x-ant-video-reason'),'hevc');hv.ctrl.abort();await sleep(80);
});
await withGateway({allowTranscode:false},async root=>{
  const {sid,key}=await connect(root);const base=root+'/iptv/stream/'+sid+'/';
  probeCodec='mpeg2video';const m=await openStream(base+key('7')+'?mode=fmp4&cid=noTrans01');probeCodec='h264';
  assert.equal(m.res.headers.get('x-ant-video'),'copy');assert.equal(m.res.headers.get('x-ant-video-reason'),'codec-mpeg2video+transcode-disabled');m.ctrl.abort();await sleep(80);
  assert.equal((await health(root)).transcode.allowed,false);
});
console.log('PASS format check: waits for another check (no probe_busy→transcode), failed check copies, MPEG-2 transcodes, HEVC copies with hevc=1, ALLOW_TRANSCODE=0 always copies');
{ // unit: no-output timeout and stall watchdog
  const t=createLiveTranscoder({spawn:spawnFn,maxJobs:1,startMs:60,stallMs:60});
  ffmpegMode='silent';
  const res=Object.assign(new EventEmitter(),{headersSent:false,destroyed:false,writableEnded:false,writeHead(s,h){this.status=s;this.headersSent=true},end(b){this.body=b;this.writableEnded=true;this.emit('close')},destroy(){this.destroyed=true;this.emit('close')},write(){return true}});
  t.start([],res,'video/mp4');await sleep(120);ffmpegMode='ok';
  assert.equal(res.status,504);assert.equal(JSON.parse(res.body).error,'transcoder_no_output');assert.equal(t.stats().active,0);
  const stuck=Object.assign(new EventEmitter(),{headersSent:false,destroyed:false,writableEnded:false,writableNeedDrain:true,writeHead(){this.headersSent=true},end(){this.writableEnded=true},destroy(){this.destroyed=true;this.emit('close')},write(){return false},once(){}});
  t.start([],stuck,'video/mp4');await sleep(5200);
  assert.ok(stuck.destroyed,'stalled viewer is dropped');assert.equal(t.stats().active,0);
  console.log('PASS live transcoder: ffmpeg that never outputs → 504 JSON; a viewer that stops draining is dropped and frees the slot');
}

// ---- browser side ----
const read=f=>fs.readFileSync(new URL('../'+f,import.meta.url),'utf8');
const storage=new Map();const fetches=[];
const ctx=vm.createContext({localStorage:{getItem:k=>storage.has(k)?storage.get(k):null,setItem:(k,v)=>storage.set(k,String(v))},navigator:{userAgent:'Mozilla/5.0 (X11; GNU/Linux) Chrome/140 Tesla/2026.38'},isSecureContext:true,MediaSource:function(){},VideoDecoder:function(){},EncodedVideoChunk:function(){},
  setTimeout,clearTimeout,performance,crypto:globalThis.crypto,AbortController,Response,
  fetch:async(url)=>{fetches.push(String(url));return new Response(JSON.stringify({error:'transcoder_busy',max:1,active:1,retry_after:1}),{status:429,headers:{'retry-after':'1','x-ant-transcodes':'1/1'}})}});
ctx.globalThis=ctx;
for(const f of ['web/titles.js','web/fmp4.js','web/webcodecs.js','web/player.js','web/diagnostics.js'])vm.runInContext(read(f),ctx);
const P=ctx.AntPlayer,D=ctx.AntDiagnostics;const chrome={canPlayType:()=>''};
const gw=P.sourcesFor('https://pi.tail1234.ts.net:8443/media/SESSION/TICKET',{origin:'https://pi.tail1234.ts.net:8443',id:'SESSION'},false);
let info=P.ladderInfo({video:chrome,sources:gw,forced:'auto',tesla:true});
assert.deepEqual([...info.order],['canvas','hlsjs','mpegts']);assert.deepEqual([...info.skipped.map(x=>x.name)],['native']);assert.match(info.skipped[0].reason,/built-in HLS/);
const direct=P.sourcesFor('https://pi.tail1234.ts.net:8443/media/SESSION/TICKET',null,false);assert.deepEqual(Object.keys(direct),['hls']);assert.match(direct.why,/not connected through the Pi gateway/);
info=P.ladderInfo({video:chrome,sources:direct,forced:'canvas',tesla:true});
assert.deepEqual([...info.order],['hlsjs']);assert.equal(info.forcedUnavailable.name,'canvas');assert.match(info.forcedUnavailable.reason,/no IPTV session/);
assert.match(info.skipped.find(x=>x.name==='mpegts').reason,/IPTV session/);
P.diag.session={via:'gateway',ok:true,iptv_session:false};assert.match(P.sourcesFor('https://x/media/S/K',null).why,/rebuild the Pi/);P.diag.session=null;
const other=P.sourcesFor('https://pi/media/OTHER/T',{origin:'https://pi',id:'SESSION'});assert.match(other.why,/current gateway session/);
ctx.isSecureContext=false;info=P.ladderInfo({video:chrome,sources:gw,forced:'canvas',tesla:true});ctx.isSecureContext=true;
assert.match(info.forcedUnavailable.reason,/secure \(HTTPS\)/);assert.ok(!info.order.includes('canvas'));
assert.match(P.withClient('https://pi/iptv/stream/S/K?mode=fmp4'),/\?mode=fmp4&cid=[0-9a-z]{12,}$/);
// Canvas engine: a 429 is retried once after Retry-After, the request carries cid, and the error explains the busy slot.
const el=()=>({className:'',classList:{add(){},remove(){}},setAttribute(){},getContext:()=>({}),remove(){},append(){}});
ctx.document={createElement:el};
const wrap=new P.__test.CanvasWrap({append(){}},{pause(){},removeAttribute(){},load(){},classList:{add(){},remove(){}}});
const t1=Date.now();await assert.rejects(wrap.load({fmp4:'https://pi/iptv/stream/S/K?mode=fmp4&video=auto'},8000),/\(HTTP 429 · transcoder_busy · 1\/1 gateway streams in use\)/);
assert.equal(fetches.length,2,'retried once');assert.ok(Date.now()-t1>=900);assert.ok(fetches.every(u=>/&cid=/.test(u)));
const st=wrap.stats();assert.equal(st.requests.length,2);assert.equal(st.requests[0].status,429);assert.equal(st.requests[0].headers['x-ant-transcodes'],'1/1');assert.ok(st.errors.some(e=>/retrying once/.test(e)));
delete ctx.document;
// Report: built from the model, scrubbed of tickets, session ids, cid and the tailnet name.
assert.equal(D.scrub('GET https://pi.tail1234.ts.net:8443/iptv/stream/SESS/TICK?mode=fmp4&cid=abcdef123'),'GET https://pi.<tailnet>.ts.net:8443/iptv/stream/…?mode=fmp4&cid=…');
P.diag.session={via:'gateway',ok:true,iptv_session:true,channels:3,at:Date.now()};
P.diag.current={channel:'CNN',at:Date.now(),preference:'canvas',tesla:true,ladder:['canvas','native','hlsjs','mpegts'],order:['canvas','hlsjs'],skipped:[{name:'native',reason:'this browser has no built-in HLS player'}],forcedUnavailable:null,hevc:false,sources:{hls:true,ts:true,fmp4:true},
  attempts:[{engine:'canvas',ms:4100,ok:false,error:'The stream didn’t start (HTTP 429 · transcoder_busy · 1/1 gateway streams in use)',status:429,stats:st},{engine:'hlsjs',ms:900,ok:true}],chosen:'hlsjs',result:'playing'};
const b={userAgent:'UA Tesla/2026',tesla:true,teslaMode:false,secureContext:true,crossOriginIsolated:false,pageProtocol:'https:',mse:true,managedMediaSource:false,videoDecoder:true,audioDecoder:true,encodedVideoChunk:true,offscreenCanvas:true,webAudio:true,nativeHls:'',audioContext:'running',screen:'1920×1200',canvasEngineReason:'',configs:[{label:'H.264 High 1080p',codec:'avc1.640028',supported:true}],aac:true,mseTypes:{}};
const g={origin:'https://pi.tail1234.ts.net:8443',status:200,ms:80,health:{engines:['relay','ts','fmp4'],iptv:true,version:GATEWAY_VERSION,transcodes:{max:1,active:1,waiting:0},transcode:{allowed:true,probe_fail:'copy'},features:['diagnostics']}};
const text=D.reportText(D.model(b,g));
for(const want of ['== Summary ==','Canvas failed: The stream didn’t start (HTTP 429','Live streams in use on the Pi: 1 of 1','== Skipped engines ==','Native: this browser has no built-in HLS player','fMP4 request: HTTP 429','x-ant-transcodes: 1/1','IPTV session: present','H.264 High 1080p (avc1.640028): supported','Tesla detected: yes','pi.<tailnet>.ts.net:8443'])assert.ok(text.includes(want),'report has: '+want+'\n'+text);
assert.ok(!/SESSION|TICKET|tail1234|cid=[0-9a-f]/.test(text),'report is scrubbed');
const old=D.gatewayVerdicts({health:{engines:['relay']}});assert.equal(old[0][0],'bad');assert.match(old[1][1],/older than the diagnostics update/);
// Panel is wired into the page, the service worker and the menus.
assert.ok(read('xtream.html').includes('<script src="web/diagnostics.js" defer></script>'));assert.ok(read('sw.js').includes("'./web/diagnostics.js'"));
assert.ok(read('web/player.js').includes("'Playback diagnostics…'")&&read('web/ui.js').includes("'Playback diagnostics'"));
console.log('PASS diagnostics (browser): ladder skip reasons (no session, insecure, no native HLS), forced engine explained, cid on gateway streams, canvas 429 retry with stats, scrubbed report text');
