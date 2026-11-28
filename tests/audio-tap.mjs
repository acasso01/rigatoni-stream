// Gateway audio tap (Canvas audio output C): MP3 frame timing, ?at= start, fan-out without a second provider
// connection or slot, and a real ffmpeg run where the tap and the fMP4 share one timeline.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import {spawn,spawnSync} from 'node:child_process';
import {EventEmitter} from 'node:events';
import {PassThrough,Readable} from 'node:stream';
import {createGateway} from '../gateway/server.mjs';
import {fmp4Arguments,TAP_ARGS} from '../gateway/iptv.mjs';
import {mp3Frame,createTapRegistry} from '../gateway/tap.mjs';
const read=f=>fs.readFileSync(new URL('../'+f,import.meta.url),'utf8');
const hasFfmpeg=spawnSync('ffmpeg',['-version']).status===0;
const sleep=ms=>new Promise(r=>setTimeout(r,ms));

// ---- ffmpeg args ----
{
  const a=fmp4Arguments('http://127.0.0.1:1/media/a/b',{tap:'mp3'});const i=a.indexOf('pipe:1');
  assert.deepEqual(a.slice(i+1),TAP_ARGS,'tap is a second output after the fMP4');assert.equal(a.at(-1),'pipe:3');assert.ok(a.includes('libmp3lame'));
  assert.ok(!fmp4Arguments('http://127.0.0.1:1/media/a/b').includes('pipe:3'),'no tap unless asked');
  console.log('PASS args: MP3 tap is a second output (pipe:3) of the same ffmpeg, only when asked');
}

// ---- registry with real MP3 ----
if(hasFfmpeg){
  const ff=spawnSync('ffmpeg',['-v','error','-f','lavfi','-i','sine=frequency=440:sample_rate=48000','-t','5',...TAP_ARGS.slice(2,-1),'pipe:1'],{maxBuffer:1<<24});
  assert.equal(ff.status,0,String(ff.stderr));const mp3=ff.stdout;
  const f0=mp3Frame(mp3,0);assert.deepEqual(f0,{len:384,samples:1152,rate:48000},'128 kb/s 48 kHz layer III frame');
  const reg=createTapRegistry({keepSec:3});
  const src=new PassThrough();const {tap}=reg.attach('s/tok12345',src);
  // feed in odd chunk sizes
  for(let i=0;i<mp3.length;i+=777)src.write(mp3.subarray(i,i+777));await sleep(10);
  const total=Math.floor(mp3.length/384);assert.equal(tap.samples,total*1152,'every frame counted');
  assert.ok(tap.frames[0].t>=tap.frames.at(-1).t-3.05,'only the last keepSec kept');
  const fakeRes=()=>{const r=new EventEmitter();Object.assign(r,{headersSent:false,destroyed:false,writableLength:0,chunks:[],status:0,writeHead(s){this.status=s;this.headersSent=true},write(b){this.chunks.push(Buffer.from(b));return true},end(){this.ended=true}});return r};
  const r1=fakeRes();const edge=tap.frames.at(-1).t;tap.listen(r1,{at:edge-1,sub:'sub1',headers:{}});
  assert.equal(r1.status,200);const st=tap.info('sub1').start;assert.ok(Math.abs(st-(edge-1))<=0.024,'starts at the frame nearest ?at=');
  assert.equal(Buffer.concat(r1.chunks).length%384,0,'whole frames only');assert.equal(mp3Frame(Buffer.concat(r1.chunks),0)?.len,384,'first byte is a frame header');
  const r2=fakeRes();tap.listen(r2,{at:edge+0.5,sub:'sub2',headers:{}});assert.equal(r2.status,0,'future ?at= waits');
  const more=spawnSync('ffmpeg',['-v','error','-f','lavfi','-i','sine=frequency=660:sample_rate=48000','-t','1',...TAP_ARGS.slice(2,-1),'pipe:1']).stdout;
  src.write(more);await sleep(10);assert.equal(r2.status,200);assert.ok(Math.abs(tap.info('sub2').start-(edge+0.5))<=0.024,'and starts when that time arrives');
  assert.ok(r1.chunks.length>1,'live listeners keep receiving');
  src.end();await sleep(10);assert.ok(r1.ended&&r2.ended,'stream end closes listeners');assert.equal(reg.get('s/tok12345'),null);
  console.log('PASS tap registry: MP3 frames timed from the ffmpeg start, ?at= start (past or future), whole frames, fan-out, end closes listeners');
}

// ---- gateway end to end (real ffmpeg behind spawnFn: lavfi instead of the provider) ----
{
  const spawned=[];
  const spawnFn=(cmd,args,opts)=>{
    const out=args.slice(args.indexOf('-i')+2).map(x=>x);const ci=out.indexOf('copy');if(ci>0&&out[ci-1]==='-c:v')out.splice(ci-1,2,'-c:v','libx264','-preset','ultrafast','-g','15');
    const c=spawn('ffmpeg',['-v','error','-re','-f','lavfi','-i','testsrc2=size=320x180:rate=15[out0];sine=frequency=440:sample_rate=48000[out1]',...out],opts);c.args=args;spawned.push(c);return c};
  const fake=b=>({response:Object.assign(Readable.from([Buffer.from(b)]),{statusCode:200,headers:{}})});
  const upstream=async i=>{const url=new URL(i);const a=url.searchParams.get('action');return {url,...fake(a==='get_live_streams'?JSON.stringify([{stream_id:7,name:'X',category_id:'1'},{stream_id:8,name:'Silent',category_id:'1'}]):a?'[]':'#EXTM3U\n')}};
  let silent=false;
  const g=createGateway({supabaseUrl:'https://v.invalid',publicKey:'k',fetchVault:async()=>new Response(JSON.stringify({saved:true,server_url:'http://provider.example',username:'u',password:'p'})),upstream,
    probe:async()=>({streams:[{type:'video',codec:'h264',pixel_format:'yuv420p'},...(silent?[]:[{type:'audio',codec:'aac'}])]}),spawnFn:hasFfmpeg?spawnFn:undefined,maxTranscodes:1,tapWaitMs:800});
  await new Promise(r=>g.listen(0,'127.0.0.1',r));const root='http://127.0.0.1:'+g.address().port;const O={Origin:'https://acasso01.github.io'};
  try{
    const j=await (await fetch(root+'/api/connect',{method:'POST',headers:{Authorization:'Bearer t'}})).json();const sid=j.iptv_session;const key=j.streams['7'].split('/').at(-1);const base=root+'/iptv/stream/'+sid+'/'+key;
    assert.ok((await (await fetch(root+'/health')).json()).features.includes('audio_tap'));
    let r=await fetch(root+'/iptv/tap/'+sid+'/nosuchtoken1');assert.equal(r.status,404,'unknown tap → 404 after a short wait');
    r=await fetch(root+'/iptv/tap/nosession/tok12345678');assert.equal(r.status,401);
    if(hasFfmpeg){
      const ac=new AbortController();const tok='TapTok_1234567';
      r=await fetch(base+'?mode=fmp4&video=auto&tap='+tok+'&cid=tapTab01',{signal:ac.signal,headers:O});assert.equal(r.status,200);
      assert.equal(r.headers.get('x-ant-tap'),'mp3');assert.match(r.headers.get('access-control-expose-headers'),/X-Ant-Tap/);assert.ok(spawned.at(-1).args.includes('pipe:3'));
      // read the fMP4 in the background (as the canvas would)
      const F=vm.createContext({});F.globalThis=F;vm.runInContext(read('web/fmp4.js'),F);const samples=[];const dm=new F.AntFmp4.Demuxer({onInit(){},onSamples:s=>samples.push(...s)});
      const rd=r.body.getReader();(async()=>{try{for(;;){const {value,done}=await rd.read();if(done)break;dm.push(value)}}catch{}})();
      await sleep(2500);
      const hj=await (await fetch(root+'/health')).json();assert.equal(hj.transcodes.active,1);
      // two listeners (e.g. a restart) — neither takes a slot nor opens the provider again
      const t1=new AbortController(),t2=new AbortController();
      const a1=await fetch(root+'/iptv/tap/'+sid+'/'+tok+'?at=1.000&sub=subA',{signal:t1.signal});assert.equal(a1.status,200);assert.equal(a1.headers.get('content-type'),'audio/mpeg');
      const a2=await fetch(root+'/iptv/tap/'+sid+'/'+tok+'?sub=subB',{signal:t2.signal});assert.equal(a2.status,200);
      const rd1=a1.body.getReader();const got=[];const until=Date.now()+1500;while(Date.now()<until){const {value,done}=await rd1.read();if(done)break;got.push(Buffer.from(value))}
      const buf=Buffer.concat(got);assert.deepEqual(mp3Frame(buf,0),{len:384,samples:1152,rate:48000});
      const info=await (await fetch(root+'/iptv/tapinfo/'+sid+'/'+tok+'?sub=subA',{headers:O})).json();assert.ok(Math.abs(info.start-1)<=0.024,'listener started at ?at=1.0 ('+info.start+')');assert.equal(info.listeners,2);
      assert.equal((await (await fetch(root+'/health')).json()).transcodes.active,1,'tap listeners take no slot');
      assert.equal(spawned.length,1,'one ffmpeg for video and both listeners');
      // one timeline: fMP4 audio and video both start at ~0, like the tap
      const fa=samples.find(s=>s.kind==='audio'),fv=samples.find(s=>s.kind==='video');assert.ok(fa&&fv);
      assert.ok(Math.abs(fa.pts/fa.timescale)<0.1&&Math.abs(fv.pts/fv.timescale)<0.1,'fMP4 timeline starts at 0 like the tap ('+fa.pts/fa.timescale+', '+fv.pts/fv.timescale+')');
      t1.abort();t2.abort();ac.abort();await sleep(300);
      assert.equal((await (await fetch(root+'/health')).json()).transcodes.active,0,'viewer gone → ffmpeg stopped');
      // a channel without audio: no tap, video still starts
      silent=true;const key8=j.streams['8'].split('/').at(-1);const ac2=new AbortController();
      r=await fetch(root+'/iptv/stream/'+sid+'/'+key8+'?mode=fmp4&tap=TapTok_silent1&cid=tapTab01',{signal:ac2.signal});assert.equal(r.status,200);assert.equal(r.headers.get('x-ant-tap'),'off:no-audio');assert.ok(!spawned.at(-1).args.includes('pipe:3'));ac2.abort();
      r=await fetch(base+'?mode=fmp4&tap=bad&cid=tapTab01');assert.equal(r.headers.get('x-ant-tap'),'off:bad-token');await r.body?.cancel();
      console.log('PASS gateway tap end to end (real ffmpeg): X-Ant-Tap mp3, audio/mpeg from ?at=, tapinfo start, no extra slot or ffmpeg, shared zero timeline, no-audio channels skip the tap');
    }else console.log('PASS gateway tap routes (ffmpeg checks skipped)');
  }finally{g.close();g.closeAllConnections?.();for(const c of spawned)try{c.kill('SIGKILL')}catch{}}
  const off=createGateway({supabaseUrl:'https://v.invalid',publicKey:'k',audioTap:false});await new Promise(r=>off.listen(0,'127.0.0.1',r));
  try{const h=await (await fetch('http://127.0.0.1:'+off.address().port+'/health')).json();assert.ok(!h.features.includes('audio_tap'),'AUDIO_TAP=0 hides the feature')}finally{off.close()}
  console.log('PASS AUDIO_TAP=0 turns the tap off');
}
