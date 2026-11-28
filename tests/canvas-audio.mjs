// Canvas audio: decode-path chain (AAC WebCodecs → Opus WebCodecs → decodeAudioData/ADTS), PCM conversion,
// gap-free batched scheduling, Tesla <audio> sink + tap-for-sound, and the gateway's &audio=opus.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import {spawnSync} from 'node:child_process';
import {EventEmitter} from 'node:events';
import {PassThrough,Readable} from 'node:stream';
import {createGateway} from '../gateway/server.mjs';
import {fmp4Arguments} from '../gateway/iptv.mjs';
const read=f=>fs.readFileSync(new URL('../'+f,import.meta.url),'utf8');
const load=(extra={})=>{const c=vm.createContext({setTimeout,clearTimeout,atob,Promise,DOMException,...extra});c.globalThis=c;vm.runInContext(read('web/canvas-audio.js'),c);return c};

// ---- ADTS framing matches ffmpeg's ----
{const A=load().AntCanvasAudio;const probe=Buffer.from(A.PROBE_ADTS,'base64');
  const info=A.ascInfo(Uint8Array.of(0x11,0x90));assert.deepEqual({...info},{objectType:2,sfi:3,channels:2});
  const len=((probe[3]&3)<<11)|(probe[4]<<3)|(probe[5]>>5);
  assert.deepEqual([...A.adtsHeader(info,len-7)],[...probe.subarray(0,7)],'ADTS header identical to ffmpeg');
  const two=A.adts(info,[Uint8Array.of(1,2,3),Uint8Array.of(4)]);assert.equal(two.length,7+3+7+1);assert.equal(two[0],0xFF);assert.equal(two[10],0xFF);
  console.log('PASS ADTS: header from AudioSpecificConfig matches ffmpeg byte for byte');}

// ---- decode path chain ----
const dec=(support)=>class{static isConfigSupported(c){return Promise.resolve({supported:support(c)})}};
const track={kind:'audio',codec:'mp4a.40.2',sampleRate:48000,channels:2,description:Uint8Array.of(0x11,0x90)};
const offline=ok=>class{constructor(){}decodeAudioData(b,res,rej){ok?res({length:5760,duration:0.12}):rej(new DOMException('Unable to decode','EncodingError'))}};
{
  let c=load({AudioDecoder:dec(()=>true),OfflineAudioContext:offline(true)});let A=c.AntCanvasAudio;
  assert.equal((await A.choosePath(track)).path,'webcodecs-aac');assert.equal(await A.requestCodec(),'aac');
  c=load({AudioDecoder:dec(x=>x.codec==='opus'),OfflineAudioContext:offline(true)});A=c.AntCanvasAudio;
  assert.equal(await A.requestCodec(),'opus','AAC rejected, Opus supported → ask the gateway for Opus');
  assert.equal((await A.choosePath({...track,codec:'opus',description:undefined})).path,'webcodecs-opus');
  let p=await A.choosePath(track);assert.equal(p.path,'decode-audio-data','old gateway still sends AAC → decodeAudioData');
  c=load({AudioDecoder:dec(()=>false),OfflineAudioContext:offline(true)});A=c.AntCanvasAudio;
  assert.equal(await A.requestCodec(),'aac');p=await A.choosePath(track);assert.equal(p.path,'decode-audio-data');assert.match(p.reason,/AudioDecoder rejects mp4a\.40\.2/);
  c=load({OfflineAudioContext:offline(true)});A=c.AntCanvasAudio;
  p=await A.choosePath(track);assert.equal(p.path,'decode-audio-data');assert.match(p.reason,/no WebCodecs AudioDecoder/);
  const s=await A.probe();assert.equal(s.audioDecoder,false);assert.equal(s.decodeAudioData,true);
  c=load({OfflineAudioContext:offline(false)});A=c.AntCanvasAudio;
  p=await A.choosePath(track);assert.equal(p.path,'none');assert.match(p.reason,/decodeAudioData cannot decode AAC/);assert.match((await A.probe()).errors.join(),/Unable to decode/);
  assert.equal((await A.choosePath(null)).path,'none');
  console.log('PASS audio path chain: AAC WebCodecs → Opus WebCodecs (gateway &audio=opus) → decodeAudioData(ADTS) → clear "no sound" reason');
}

// ---- AudioData → planar Float32, incl. Chromium builds whose copyTo can't convert ----
{const A=load().AntCanvasAudio;
  const ad=(format,data,ch,n,convert)=>({format,numberOfChannels:ch,numberOfFrames:n,allocationSize:({planeIndex})=>/-planar$/.test(format)?n*data.BYTES_PER_ELEMENT:data.byteLength,
    copyTo(dst,{planeIndex,format:f}){if(f&&f!==format&&!convert)throw new TypeError('format conversion unsupported');if(f==='f32-planar'&&convert){for(let i=0;i<n;i++)dst[i]=planeIndex===0?0.5:-0.5;return}
      if(/-planar$/.test(format))dst.set(data.subarray(planeIndex*n,(planeIndex+1)*n));else dst.set(data)}});
  let r=A.planes(ad('f32-planar',new Float32Array([0.5,0.5,-0.5,-0.5]),2,2,true));assert.equal(r.converted,undefined);assert.deepEqual([...r.planes[1]],[-0.5,-0.5]);
  r=A.planes(ad('s16',new Int16Array([16384,-16384,16384,-16384]),2,2,false));assert.match(r.converted,/manual s16/);assert.deepEqual([...r.planes[0]],[0.5,0.5]);assert.deepEqual([...r.planes[1]],[-0.5,-0.5]);
  r=A.planes(ad('f32',new Float32Array([0.25,-0.25,0.75,-0.75]),2,2,false));assert.deepEqual([...r.planes[0]],[0.25,0.75]);
  r=A.planes(ad('s16-planar',new Int16Array([32767,0,-32768,0]),2,2,false));assert.ok(Math.abs(r.planes[0][0]-1)<1e-3);assert.equal(r.planes[1][0],-1);
  console.log('PASS PCM: f32-planar copyTo, plus manual s16/f32/planar conversion when copyTo cannot convert (silent before)');}

// ---- batching + gap-free chaining + late handling ----
{const A=load().AntCanvasAudio;
  const ctx={currentTime:10,started:[],createBuffer:(ch,n,rate)=>({duration:n/rate,copyToChannel(){},getChannelData:()=>new Float32Array(n).fill(0.1)}),createBufferSource(){const s={connect(){},start:(w,o)=>ctx.started.push({w,o,d:s.buffer.duration}),stop(){}};return s}};
  const out=new A.AudioOut(ctx,{},t=>10+t,{batchSec:0.2});const f=()=>[new Float32Array(1024),new Float32Array(1024)];
  for(let i=0;i<9;i++)out.push(f(),48000,i*1024/48000);assert.equal(ctx.started.length,0,'batches ~0.2 s, not one node per AAC frame');
  out.push(f(),48000,9*1024/48000);assert.equal(ctx.started.length,1);assert.equal(ctx.started[0].w,10);
  for(let i=10;i<20;i++)out.push(f(),48000,i*1024/48000+0.004);// 4 ms jitter → still chained
  assert.equal(ctx.started.length,2);assert.ok(Math.abs(ctx.started[1].w-(ctx.started[0].w+ctx.started[0].d))<1e-9,'next buffer starts exactly where the last ends');
  assert.ok(out.stats.level>0.09);
  ctx.currentTime=20;out.next=0;out.play(ctx.createBuffer(2,4800,48000),9.95,0);assert.equal(ctx.started.at(-1).o.toFixed(2),'0.05','partly late: start mid-buffer');
  out.play(ctx.createBuffer(2,4800,48000),5,0);assert.equal(out.stats.late,1,'fully late: dropped and counted');
  console.log('PASS scheduling: ~0.2 s batches, gap-free chaining across jitter, late buffers trimmed or dropped');}

// ---- player: output modes A/B/C/D, tap-for-sound, 48 kHz context with fallback ----
{
  const els=[];const mk=tag=>{const e=new EventEmitter();const attrs={};Object.assign(e,{tagName:tag,hidden:false,paused:true,loop:false,srcObject:null,readyState:0,currentTime:0,volume:1,muted:false,
    setAttribute(k,v){attrs[k]=v},getAttribute(k){return k==='src'?(e._src??null):attrs[k]??null},removeAttribute(k){if(k==='src')e._src=null;delete attrs[k]},load(){},pause(){e.paused=true},
    play(){if(ctxv.allowPlay){this.paused=false;return Promise.resolve()}return Promise.reject(Object.assign(Error('blocked'),{name:'NotAllowedError'}))},addEventListener(t,f){e.on(t,f)}});
    Object.defineProperty(e,'src',{get(){return e._src||''},set(v){e._src=v}});els.push(e);return e};
  let created=[];
  class AC{constructor(o){if(o&&o.sampleRate===48000&&ctxv.reject48)throw new DOMException('rate','NotSupportedError');created.push(o);this.state='suspended';this.sampleRate=o?.sampleRate||44100;this.destination={kind:'dest'}}createMediaStreamDestination(){return {stream:{id:'s'}}}addEventListener(){}resume(){if(ctxv.allowPlay)this.state='running';return Promise.resolve()}}
  const storage=new Map();
  const ctxv=vm.createContext({AudioContext:AC,allowPlay:false,reject48:false,btoa,localStorage:{getItem:k=>storage.get(k)??null,setItem:(k,v)=>storage.set(k,String(v))},navigator:{userAgent:'Mozilla/5.0 (X11; GNU/Linux) Chrome/140 Tesla/2026.38'},
    document:{readyState:'complete',getElementById:()=>null,createElement:mk,body:{append(){},classList:{contains:()=>false}},addEventListener(){}},setTimeout,clearTimeout,crypto:globalThis.crypto});
  ctxv.globalThis=ctxv;for(const f of ['web/canvas-audio.js','web/webcodecs.js','web/player.js'])vm.runInContext(read(f),ctxv);
  const au=ctxv.AntPlayer.audio;const c=au.context();assert.equal(created[0].sampleRate,48000,'context asks for 48 kHz');
  // Auto in Tesla = A: Web Audio to the speakers plus a hidden <audio> looping a real near-silent WAV.
  assert.equal(au.resolvedMode(),'unlock');assert.equal(au.wantTap(),true,'Tesla always asks the gateway for the audio tap');
  let node=au.output(c);assert.equal(node,c.destination);assert.equal(au.sinkInfo().kind,'destination+quiet');assert.match(els[0].src,/^data:audio\/wav;base64,/);assert.equal(els[0].loop,true);
  assert.equal(au.sinkBlocked(),true,'quiet element paused before a tap → Tap for sound');
  await new Promise(r=>setTimeout(r,0));assert.equal(au.sinkInfo().lastError,'NotAllowedError');
  ctxv.allowPlay=true;au.unlock(true);await new Promise(r=>setTimeout(r,0));assert.equal(au.sinkBlocked(),false,'first tap plays it');assert.equal(c.state,'running');
  // B: MediaStream → the same element (src cleared).
  au.outputMode='element';node=au.output(c);assert.equal(node.stream.id,'s');assert.equal(els[0].srcObject.id,'s');assert.equal(els[0].src,'');assert.equal(au.sinkInfo().kind,'element');assert.equal(els.length,1,'one element reused');
  // C: network element from the gateway tap; Web Audio still ends at destination (the engine mutes it).
  au.outputMode='network';node=au.output(c);assert.equal(node,c.destination);assert.equal(au.sinkInfo().kind,'network');
  const a=au.startNetwork('https://gw/iptv/tap/s/tok?at=12.000&sub=x',12);assert.equal(a.srcObject,null);assert.equal(a.src,'https://gw/iptv/tap/s/tok?at=12.000&sub=x');assert.equal(a.loop,false);
  await new Promise(r=>setTimeout(r,0));assert.equal(au.netTime(),null,'no clock until it really plays');a.readyState=3;a.currentTime=1.5;assert.equal(au.netTime(),13.5);au.net.start=11.9;assert.equal(au.netTime(),13.4,'gateway-reported start wins');
  au.setVolume(0.3);au.applyNet();assert.equal(a.volume,0.3);
  au.stopNetwork();assert.equal(au.netTime(),null);assert.equal(els[0].src,'');
  // D: Web Audio only, element emptied.
  au.outputMode='direct';assert.equal(au.output(c),c.destination);assert.equal(au.sinkInfo().kind,'destination');assert.equal(au.sinkBlocked(),false);assert.equal(au.wantTap(),true);
  au.boost=4;assert.equal(au.boost,4);au.boost=3;assert.equal(au.boost,1,'only ×1/×2/×4');
  au.outputMode='bogus';assert.equal(au.outputMode,'auto');
  ctxv.AntPlayer.audio.ctx=null;ctxv.reject48=true;created=[];const c2=au.context();assert.ok(c2,'falls back when 48 kHz is rejected');assert.equal(created[0].sampleRate,undefined);
  // Quiet WAV: valid RIFF header, ±8 LSB dither (inaudible, not digital zero).
  const w=ctxv.AntCanvasAudio.quietWav();const dv=new DataView(w.buffer);assert.equal(String.fromCharCode(...w.slice(0,4)),'RIFF');assert.equal(dv.getUint32(24,true),8000);
  let mx=0,nz=0;for(let i=44;i<w.length;i+=2){const v=dv.getInt16(i,true);mx=Math.max(mx,Math.abs(v));if(v)nz++}assert.ok(mx<=8&&nz>1000);
  assert.equal(ctxv.AntCanvasAudio.tapUrls('https://gw.example:8443/iptv/stream/S1/K1?mode=fmp4&cid=x','TOKEN123').audio(3.21,'sub1'),'https://gw.example:8443/iptv/tap/S1/TOKEN123?at=3.210&sub=sub1');
  console.log('PASS output modes: A quiet-element unlock (Tesla auto), B MediaStream element, C network element + clock, D direct, one shared element, boost, tap for sound, 48 kHz fallback');
}

// ---- gateway: &audio=opus ----
{
  const a=fmp4Arguments('http://127.0.0.1:1/media/a/b',{audio:'opus'});assert.ok(a.includes('libopus')&&!a.includes('aac'));
  const d=fmp4Arguments('http://127.0.0.1:1/media/a/b');assert.ok(d.includes('aac')&&!d.includes('libopus'),'AAC stays the default');
  const spawnFn=(cmd,args)=>{const c=new EventEmitter();c.args=args;c.stdout=new PassThrough();c.stderr=new PassThrough();c.kill=()=>{clearInterval(c.t);setImmediate(()=>c.emit('exit'))};c.t=setInterval(()=>c.stdout.write('x'),20);spawned.push(c);return c};const spawned=[];
  const fake=b=>({response:Object.assign(Readable.from([Buffer.from(b)]),{statusCode:200,headers:{}})});
  const upstream=async i=>{const url=new URL(i);const a=url.searchParams.get('action');return {url,...fake(a==='get_live_streams'?JSON.stringify([{stream_id:7,name:'X',category_id:'1'}]):a?'[]':'#EXTM3U\n')}};
  const g=createGateway({supabaseUrl:'https://v.invalid',publicKey:'k',fetchVault:async()=>new Response(JSON.stringify({saved:true,server_url:'http://provider.example',username:'u',password:'p'})),upstream,probe:async()=>({streams:[{type:'video',codec:'h264',pixel_format:'yuv420p'}]}),spawnFn,maxTranscodes:1});
  await new Promise(r=>g.listen(0,'127.0.0.1',r));const root='http://127.0.0.1:'+g.address().port;
  try{const j=await (await fetch(root+'/api/connect',{method:'POST',headers:{Authorization:'Bearer t'}})).json();const base=root+'/iptv/stream/'+j.iptv_session+'/'+j.streams['7'].split('/').at(-1);
    assert.ok((await (await fetch(root+'/health')).json()).features.includes('audio_opus'));
    let ac=new AbortController();let r=await fetch(base+'?mode=fmp4&audio=opus&cid=opusTab1',{signal:ac.signal,headers:{Origin:'https://acasso01.github.io'}});assert.equal(r.status,200);assert.equal(r.headers.get('x-ant-audio'),'opus');assert.match(r.headers.get('access-control-expose-headers'),/X-Ant-Audio/);
    assert.ok(spawned.at(-1).args.includes('libopus'));ac.abort();
    r=await fetch(base+'?mode=fmp4&audio=flac&cid=opusTab1');assert.equal(r.status,400);assert.equal((await r.json()).error,'invalid_audio_mode');
  }finally{g.close();g.closeAllConnections?.()}
  // real ffmpeg: Opus in fragmented MP4 parses as an "opus" track for WebCodecs
  if(spawnSync('ffmpeg',['-version']).status===0){
    const ff=spawnSync('ffmpeg',['-v','error','-f','lavfi','-i','testsrc2=size=320x180:rate=15','-f','lavfi','-i','sine=frequency=440:sample_rate=48000','-t','2','-map','0:v','-map','1:a','-c:v','libx264','-preset','ultrafast','-c:a','libopus','-b:a','128k','-ac','2','-ar','48000','-f','mp4','-movflags','frag_keyframe+empty_moov+default_base_moof','-frag_duration','1000000','pipe:1'],{maxBuffer:1<<26});
    assert.equal(ff.status,0,String(ff.stderr));
    const F=vm.createContext({});F.globalThis=F;vm.runInContext(read('web/fmp4.js'),F);
    let init=null,samples=[];new F.AntFmp4.Demuxer({onInit:i=>init=i,onSamples:s=>samples.push(...s)}).push(new Uint8Array(ff.stdout));
    const at=[...init.tracks.values()].find(t=>t.kind==='audio');assert.equal(at.codec,'opus');assert.equal(at.channels,2);assert.ok(samples.some(s=>s.kind==='audio'));
    console.log('PASS gateway &audio=opus: libopus args, X-Ant-Audio header (exposed), invalid value 400, real ffmpeg Opus fMP4 demuxes as "opus"');
  }else console.log('PASS gateway &audio=opus (ffmpeg checks skipped)');
}
