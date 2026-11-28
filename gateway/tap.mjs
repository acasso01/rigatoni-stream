// Audio tap: the canvas stream's ffmpeg also writes the audio as MP3 to pipe:3; this fans it out to
// plain <audio src> elements (Tesla only reliably plays browser sound from a real media element).
// It never opens another provider connection and never takes a MAX_TRANSCODES slot: one ffmpeg, two outputs.
// Each MP3 frame is timed (samples / rate from the start of the ffmpeg run, the same zero as the fMP4
// timeline), the last keepSec are kept, and a listener can start at a requested media time (?at=) so the
// page can lock the canvas picture to the element's clock.
const BR1=[0,32,40,48,56,64,80,96,112,128,160,192,224,256,320],BR2=[0,8,16,24,32,40,48,56,64,80,96,112,128,144,160];
const RATES={3:[44100,48000,32000],2:[22050,24000,16000],0:[11025,12000,8000]};
// MPEG audio layer III frame header at b[i] → {len,samples,rate}, or null.
export function mp3Frame(b,i=0){
  if(i+4>b.length||b[i]!==0xFF||(b[i+1]&0xE0)!==0xE0)return null;
  const ver=(b[i+1]>>3)&3,layer=(b[i+1]>>1)&3;if(ver===1||layer!==1)return null;
  const bri=(b[i+2]>>4)&15,sri=(b[i+2]>>2)&3,pad=(b[i+2]>>1)&1;if(!bri||bri===15||sri===3)return null;
  const v1=ver===3,rate=RATES[ver][sri],samples=v1?1152:576,br=(v1?BR1:BR2)[bri]*1000;
  return {len:Math.floor(samples/8*br/rate)+pad,samples,rate};
}
export const TOKEN=/^[A-Za-z0-9_-]{8,40}$/;
export function createTapRegistry({keepSec=12,waitMs=6000,maxListeners=4,maxBuffered=2*1024*1024,now=Date.now}={}){
  const taps=new Map(),waiters=new Map();
  class Tap{
    constructor(key){this.key=key;this.pending=Buffer.alloc(0);this.frames=[];this.samples=0;this.rate=0;this.listeners=new Set();this.ended=false;this.bytes=0;this.created=now();this.subs=new Map()}
    push(chunk){
      let b=this.pending.length?Buffer.concat([this.pending,chunk]):chunk,i=0;const out=[];
      while(i+4<=b.length){
        const f=mp3Frame(b,i);
        if(!f){i++;continue}             // resync on garbage (ID3, partial frame)
        if(i+f.len>b.length)break;
        this.rate=f.rate;const frame={t:this.samples/f.rate,d:f.samples/f.rate,buf:b.subarray(i,i+f.len)};
        this.samples+=f.samples;this.frames.push(frame);out.push(frame);i+=f.len;
      }
      this.pending=Buffer.from(b.subarray(i));
      if(!out.length)return;
      const edge=out.at(-1).t;let drop=0;while(drop<this.frames.length&&this.frames[drop].t<edge-keepSec)drop++;if(drop)this.frames.splice(0,drop);
      for(const l of [...this.listeners]){
        if(l.start==null){const k=out.findIndex(f=>f.t+f.d/2>=l.at);if(k<0)continue;this.begin(l,out.slice(k))}
        else this.write(l,Buffer.concat(out.map(f=>f.buf)));
      }
    }
    begin(l,frames){l.start=frames[0].t;if(l.sub)this.subs.set(l.sub,{start:l.start,at:l.at,since:now()});if(this.subs.size>16)this.subs.delete(this.subs.keys().next().value);
      if(!l.res.headersSent)l.res.writeHead(200,l.headers);this.write(l,Buffer.concat(frames.map(f=>f.buf)))}
    write(l,buf){if(l.res.destroyed){this.listeners.delete(l);return}
      if(l.res.writableLength>maxBuffered){this.listeners.delete(l);try{l.res.destroy()}catch{};return}
      this.bytes+=buf.length;l.res.write(buf)}
    listen(res,{at,sub,headers}){
      if(this.listeners.size>=maxListeners){const old=this.listeners.values().next().value;this.listeners.delete(old);try{old.res.end()}catch{}}
      const edge=this.frames.length?this.frames.at(-1).t:0;
      // No ?at=: one second behind the live edge (a little buffer so the element can start at once).
      const want=Number.isFinite(at)?at:Math.max(0,edge-1);
      const l={res,at:want,sub,headers,start:null};this.listeners.add(l);res.on('close',()=>this.listeners.delete(l));
      if(this.frames.length&&want<=edge+0.001){let k=this.frames.findIndex(f=>f.t+f.d/2>=want);if(k<0)k=this.frames.length-1;this.begin(l,this.frames.slice(k))}
      return l;
    }
    end(){if(this.ended)return;this.ended=true;for(const l of this.listeners){try{if(!l.res.headersSent)l.res.writeHead(410,{'Content-Type':'application/json'});l.res.end()}catch{}}this.listeners.clear()}
    info(sub){const s=sub&&this.subs.get(sub);return {live:this.frames.length?this.frames.at(-1).t+this.frames.at(-1).d:0,oldest:this.frames[0]?.t??0,rate:this.rate,listeners:this.listeners.size,...(s?{start:s.start,at:s.at}:{})}}
  }
  return {
    // ffmpeg's pipe:3 for this key. Always drained, listeners or not, so it can never stall the video output.
    attach(key,stream){
      taps.get(key)?.end();const tap=new Tap(key);taps.set(key,tap);
      stream.on('data',c=>{try{tap.push(c)}catch{}});stream.on('error',()=>{});
      const done=()=>{tap.end();if(taps.get(key)===tap)taps.delete(key)};stream.on('end',done);stream.on('close',done);
      for(const w of waiters.get(key)||[])w(tap);waiters.delete(key);
      return {end:done,tap};
    },
    get(key){return taps.get(key)||null},
    // Wait briefly for the tap: the page may ask for the audio a moment before its video request starts ffmpeg.
    async wait(key,{signal}={}){const t=taps.get(key);if(t)return t;
      return new Promise(resolve=>{const list=waiters.get(key)||[];const w=tap=>{clearTimeout(timer);resolve(tap)};list.push(w);waiters.set(key,list);
        const timer=setTimeout(()=>{const l=waiters.get(key)||[];const i=l.indexOf(w);if(i>=0)l.splice(i,1);if(!l.length)waiters.delete(key);resolve(null)},waitMs);timer.unref?.();
        signal?.addEventListener?.('abort',()=>{clearTimeout(timer);resolve(null)})})},
    stats(){return {taps:taps.size,listeners:[...taps.values()].reduce((n,t)=>n+t.listeners.size,0)}},
    close(){for(const t of taps.values())t.end();taps.clear()}
  };
}
