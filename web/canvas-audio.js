/* Ant Streams — audio for the WebCodecs canvas engine.
   Decode chain, picked per stream and recorded for Diagnostics:
     1. WebCodecs AudioDecoder, AAC (mp4a.40.2) — what the gateway sends by default
     2. WebCodecs AudioDecoder, Opus — page asks the gateway for &audio=opus when AAC isn't supported but Opus is
     3. Web Audio decodeAudioData on ADTS-wrapped AAC — needs no AudioDecoder at all
   Output: decoded PCM is batched (~0.2 s per AudioBufferSourceNode, gap-free chaining) into a GainNode that
   feeds either the AudioContext destination or, in Tesla's browser, a MediaStream played by a hidden <audio>
   element. Tesla only routes browser sound to the car speakers while an HTML media element is playing; an
   audio-only element is not paused in Drive. */
(function(root){
'use strict';
// 0.12 s of AAC-LC stereo silence (ADTS), used to test decodeAudioData support.
const PROBE_ADTS='//FMgAPf/N4CAExhdmM2MS4xOS4xMDEAQiAIwRg4//FMgAG//CEQBGCMHP/xTIABv/whEARgjBz/8UyAAb/8IRAEYIwc//FMgAG//CEQBGCMHP/xTIABv/whEARgjBz/8UyAAb/8IRAEYIwc';
const b64=s=>{const bin=root.atob?root.atob(s):Buffer.from(s,'base64').toString('binary');const u=new Uint8Array(bin.length);for(let i=0;i<bin.length;i++)u[i]=bin.charCodeAt(i);return u};
const withTimeout=(p,ms,v)=>Promise.race([p,new Promise(r=>setTimeout(()=>r(v),ms))]);
const AAC={codec:'mp4a.40.2',sampleRate:48000,numberOfChannels:2};
const OPUS={codec:'opus',sampleRate:48000,numberOfChannels:2};
let support=null;
// What this browser can do for canvas audio. Cached per page; force=true re-probes.
function probe(force=false){
  if(support&&!force)return support;
  support=(async()=>{
    const out={audioDecoder:typeof root.AudioDecoder==='function',aac:false,opus:false,decodeAudioData:false,errors:[]};
    if(out.audioDecoder){
      for(const [k,cfg] of [['aac',AAC],['opus',OPUS]]){
        try{const r=await withTimeout(root.AudioDecoder.isConfigSupported(cfg),3000,{supported:false,timeout:true});out[k]=!!r.supported;if(r.timeout)out.errors.push(k+': isConfigSupported timed out')}
        catch(e){out.errors.push(k+': '+(e?.message||e))}
      }
    }
    const Off=root.OfflineAudioContext||root.webkitOfflineAudioContext;
    if(Off){try{const ctx=new Off(2,4800,48000);const buf=await withTimeout(new Promise((res,rej)=>{const p=ctx.decodeAudioData(b64(PROBE_ADTS).buffer,res,rej);if(p?.then)p.then(res,rej)}),3000,null);out.decodeAudioData=!!(buf&&buf.length>0);if(!buf)out.errors.push('decodeAudioData: timed out')}catch(e){out.errors.push('decodeAudioData: '+(e?.message||e?.name||e))}}
    return out;
  })();
  return support;
}
// Which audio the page should ask the gateway for (before the stream starts).
async function requestCodec(){const s=await probe();return !s.aac&&s.opus?'opus':'aac'}
// Pick the decode path for a track the demuxer found.
async function choosePath(track,sup){
  if(!track||!track.codec)return {path:'none',reason:'stream has no audio track'};
  const s=sup||await probe();
  const isAac=/^mp4a\.40\./.test(track.codec),isOpus=track.codec==='opus';
  if(typeof root.AudioDecoder==='function'){
    const cfg={codec:track.codec,sampleRate:track.sampleRate,numberOfChannels:track.channels,...(track.description&&!isOpus?{description:track.description}:{})};
    let ok=false,err='';try{ok=!!(await withTimeout(root.AudioDecoder.isConfigSupported(cfg),3000,{supported:false})).supported}catch(e){err=String(e?.message||e)}
    if(ok)return {path:isOpus?'webcodecs-opus':'webcodecs-aac',reason:'AudioDecoder supports '+track.codec,config:cfg};
    if(isAac&&s.decodeAudioData)return {path:'decode-audio-data',reason:'AudioDecoder rejects '+track.codec+(err?' ('+err+')':'')+'; using Web Audio decodeAudioData'};
    return {path:'none',reason:'AudioDecoder rejects '+track.codec+(err?' ('+err+')':'')+(isAac?' and decodeAudioData cannot decode AAC':'')};
  }
  if(isAac&&s.decodeAudioData)return {path:'decode-audio-data',reason:'no WebCodecs AudioDecoder in this browser; using Web Audio decodeAudioData'};
  return {path:'none',reason:'no WebCodecs AudioDecoder'+(isAac?' and decodeAudioData cannot decode AAC':'')+' in this browser'};
}
// ---- ADTS ----
function ascInfo(asc){if(!asc||asc.length<2)return null;const ot=asc[0]>>3,sfi=((asc[0]&7)<<1)|(asc[1]>>7),ch=(asc[1]>>3)&15;return {objectType:ot,sfi,channels:ch}}
function adtsHeader(info,payloadLength){
  const len=payloadLength+7,p=Math.max(0,Math.min(3,info.objectType-1));
  return Uint8Array.of(0xFF,0xF1,(p<<6)|((info.sfi&15)<<2)|((info.channels>>2)&1),((info.channels&3)<<6)|((len>>11)&3),(len>>3)&0xFF,((len&7)<<5)|0x1F,0xFC);
}
function adts(info,frames){
  let n=0;for(const f of frames)n+=f.length+7;const out=new Uint8Array(n);let o=0;
  for(const f of frames){out.set(adtsHeader(info,f.length),o);o+=7;out.set(f,o);o+=f.length}
  return out;
}
// ---- AudioData → planar Float32 (copyTo conversion is missing in some Chromium builds) ----
function planes(d){
  const ch=d.numberOfChannels,n=d.numberOfFrames,out=[];
  try{for(let c=0;c<ch;c++){const p=new Float32Array(n);d.copyTo(p,{planeIndex:c,format:'f32-planar'});out.push(p)}return {planes:out}}catch(e){out.length=0;var convErr=e}
  const f=d.format||'';
  const read=(Arr,plane,scale,offset=0)=>{const a=new Arr(d.allocationSize({planeIndex:plane})/Arr.BYTES_PER_ELEMENT);d.copyTo(a,{planeIndex:plane});return {a,scale,offset}};
  if(/-planar$/.test(f)){
    for(let c=0;c<ch;c++){const {a,scale,offset}=f.startsWith('f32')?read(Float32Array,c,1):f.startsWith('s16')?read(Int16Array,c,1/32768):f.startsWith('s32')?read(Int32Array,c,1/2147483648):read(Uint8Array,c,1/128,-128);const p=new Float32Array(n);for(let i=0;i<n;i++)p[i]=(a[i]+offset)*scale;out.push(p)}
  }else{
    const {a,scale,offset}=f==='f32'?read(Float32Array,0,1):f==='s16'?read(Int16Array,0,1/32768):f==='s32'?read(Int32Array,0,1/2147483648):read(Uint8Array,0,1/128,-128);
    for(let c=0;c<ch;c++){const p=new Float32Array(n);for(let i=0;i<n;i++)p[i]=(a[i*ch+c]+offset)*scale;out.push(p)}
  }
  return {planes:out,converted:'manual '+f+' (copyTo f32-planar failed: '+(convErr?.message||convErr)+')'};
}
// ---- scheduling ----
// map(mediaSec) → AudioContext time or null when the picture clock hasn't started yet.
class AudioOut{
  constructor(ctx,node,map,{batchSec=0.2}={}){
    this.ctx=ctx;this.node=node;this.map=map;this.batchSec=batchSec;this.sources=new Set();this.next=0;this.pend=null;
    this.stats={buffers:0,scheduledSec:0,late:0,lateSec:0,level:0,lastError:null,aheadSec:0};
  }
  // planar Float32 PCM starting at media time t (s)
  push(pl,rate,t){
    const p=this.pend;const n=pl[0]?.length||0;if(!n)return;
    if(p&&(p.rate!==rate||p.ch!==pl.length||Math.abs(p.t+p.frames/rate-t)>0.03))this.flush();
    if(!this.pend)this.pend={rate,ch:pl.length,t,frames:0,chunks:[]};
    this.pend.chunks.push(pl);this.pend.frames+=n;
    if(this.pend.frames/rate>=this.batchSec)this.flush();
  }
  flush(){
    const p=this.pend;this.pend=null;if(!p)return;
    try{
      const buf=this.ctx.createBuffer(p.ch,p.frames,p.rate);
      for(let c=0;c<p.ch;c++){const dst=new Float32Array(p.frames);let o=0;for(const pl of p.chunks){dst.set(pl[c],o);o+=pl[c].length}buf.copyToChannel(dst,c)}
      this.play(buf,p.t,0);
    }catch(e){this.stats.lastError='createBuffer: '+(e?.message||e)}
  }
  // AudioBuffer whose sample `trimSec` corresponds to media time t
  play(buf,t,trimSec){
    const when0=this.map(t);if(when0==null)return;
    const now=this.ctx.currentTime;let when=when0;
    if(this.next&&Math.abs(when-this.next)<0.05)when=this.next;
    let offset=trimSec;const dur=buf.duration-trimSec;if(dur<=0)return;
    if(when<now-0.01){const behind=now-when;if(behind>=dur){this.stats.late++;this.stats.lateSec+=dur;return}offset+=behind;when=now}
    try{
      const src=this.ctx.createBufferSource();src.buffer=buf;src.connect(this.node);src.onended=()=>this.sources.delete(src);this.sources.add(src);
      src.start(when,offset);this.next=when+(buf.duration-offset);
      this.stats.buffers++;this.stats.scheduledSec+=buf.duration-offset;this.stats.aheadSec=Math.max(0,this.next-now);
      const d=buf.getChannelData(0);let s=0,k=0;for(let i=0;i<d.length;i+=16){s+=d[i]*d[i];k++}this.stats.level=k?Math.sqrt(s/k):0;
    }catch(e){this.stats.lastError='start: '+(e?.message||e)}
  }
  stop(){for(const s of this.sources)try{s.stop()}catch{};this.sources.clear();this.pend=null;this.next=0}
}
// AAC frames → ADTS chunks → decodeAudioData → AudioOut. Each chunk carries the previous frame so the
// decoder's first (overlap-less) frame can be trimmed, avoiding a click at every chunk boundary.
class AdtsDecoder{
  constructor(ctx,out,track,{chunkFrames=24}={}){
    this.ctx=ctx;this.out=out;this.info=ascInfo(track.description)||{objectType:2,sfi:3,channels:Math.min(7,track.channels||2)};
    this.rate=track.sampleRate||48000;this.chunkFrames=chunkFrames;this.frames=[];this.prev=null;this.chain=Promise.resolve();this.closed=false;
    this.stats={decodedChunks:0,errors:0,lastError:null};
  }
  push(data,t){this.frames.push({data:new Uint8Array(data),t});if(this.frames.length>=this.chunkFrames)this.flush()}
  flush(){
    const fr=this.frames;this.frames=[];if(!fr.length)return;
    const lead=this.prev;this.prev=fr[fr.length-1];
    const bytes=adts(this.info,[...(lead?[lead.data]:[]),...fr.map(f=>f.data)]);
    this.chain=this.chain.then(()=>this.closed?null:new Promise((res,rej)=>{const p=this.ctx.decodeAudioData(bytes.buffer,res,rej);if(p?.then)p.then(res,rej)}).then(buf=>{
      if(this.closed||!buf)return;this.stats.decodedChunks++;
      const n=fr.length*1024/this.rate;const trim=Math.max(0,buf.duration-n);
      this.out.play(buf,fr[0].t,lead?Math.min(trim,1024/this.rate*1.5):0);
    }).catch(e=>{this.stats.errors++;this.stats.lastError=String(e?.message||e?.name||e)}));
  }
  close(){this.closed=true;this.frames=[];this.prev=null}
}
// A 1 s mono 16-bit WAV of near-silence (±8 LSB dither, about −72 dBFS: inaudible, but not digital zero, so
// a browser that only treats "audible" media as playing still counts it). Looped by a real-src <audio> element
// to give the page media/audio focus while the sound itself goes through Web Audio.
function quietWav(rate=8000,seconds=1){
  const n=rate*seconds,buf=new ArrayBuffer(44+n*2),v=new DataView(buf);const str=(o,t)=>{for(let i=0;i<t.length;i++)v.setUint8(o+i,t.charCodeAt(i))};
  str(0,'RIFF');v.setUint32(4,36+n*2,true);str(8,'WAVE');str(12,'fmt ');v.setUint32(16,16,true);v.setUint16(20,1,true);v.setUint16(22,1,true);
  v.setUint32(24,rate,true);v.setUint32(28,rate*2,true);v.setUint16(32,2,true);v.setUint16(34,16,true);str(36,'data');v.setUint32(40,n*2,true);
  let x=12345;for(let i=0;i<n;i++){x=(x*1103515245+12345)&0x7fffffff;v.setInt16(44+i*2,(x>>16)%17-8,true)}
  return new Uint8Array(buf);
}
let quietUrl=null;
function quietSrc(){
  if(quietUrl)return quietUrl;const bytes=quietWav();
  try{if(root.URL?.createObjectURL&&root.Blob){quietUrl=root.URL.createObjectURL(new root.Blob([bytes],{type:'audio/wav'}));return quietUrl}}catch{}
  if(typeof root.btoa!=='function')return null;let bin='';for(let i=0;i<bytes.length;i++)bin+=String.fromCharCode(bytes[i]);quietUrl='data:audio/wav;base64,'+root.btoa(bin);return quietUrl;
}
// Gateway audio tap address for a canvas stream URL (…/iptv/stream/<session>/<key>?…) and a token.
function tapUrls(streamUrl,token){
  const m=String(streamUrl||'').match(/^(https?:\/\/[^/?#]+)\/iptv\/stream\/([A-Za-z0-9_-]+)\//);if(!m||!token)return null;
  return {audio:(at,sub)=>m[1]+'/iptv/tap/'+m[2]+'/'+token+'?at='+(Math.max(0,Number(at)||0)).toFixed(3)+'&sub='+sub,info:sub=>m[1]+'/iptv/tapinfo/'+m[2]+'/'+token+'?sub='+sub};
}
function token(n=20){const a='ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_-';let s='';const r=new Uint8Array(n);try{root.crypto.getRandomValues(r)}catch{for(let i=0;i<n;i++)r[i]=Math.random()*256}for(let i=0;i<n;i++)s+=a[r[i]&63];return s}
const api={probe,requestCodec,choosePath,adts,adtsHeader,ascInfo,planes,AudioOut,AdtsDecoder,PROBE_ADTS,quietWav,quietSrc,tapUrls,token,_reset(){support=null}};
root.AntCanvasAudio=api;
if(typeof module==='object'&&module.exports)module.exports=api;
})(typeof globalThis!=='undefined'?globalThis:window);
