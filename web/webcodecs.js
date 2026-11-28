/* Ant Streams — WebCodecs canvas engine (Gigaplay-style).
   Streams fragmented MP4 from the Pi gateway (/iptv/stream/...?mode=fmp4), decodes it with
   VideoDecoder/AudioDecoder and paints frames to a <canvas>, with audio through Web Audio.
   Drawing the frames ourselves keeps playback going where a browser pauses <video>
   (Tesla's browser pauses <video> once the car leaves Park). Needs a secure context. */
(function(root){
'use strict';
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
function supportReason(){
  if(!root.isSecureContext)return 'page is not a secure (HTTPS) context, so the browser hides WebCodecs';
  if(typeof root.VideoDecoder!=='function')return 'this browser has no WebCodecs VideoDecoder';
  if(typeof root.EncodedVideoChunk!=='function')return 'this browser has no WebCodecs EncodedVideoChunk';
  return '';
}
function supported(){return !supportReason()}
const ANT_HEADERS=['x-ant-tap','x-ant-audio','x-ant-video','x-ant-video-reason','x-ant-source-codec','x-ant-transcodes','x-ant-gateway','x-ant-replaced','retry-after','content-type'];
async function canDecode(codec='avc1.64001f',width=1280,height=720){
  if(!supported())return false;
  try{return !!(await VideoDecoder.isConfigSupported({codec,codedWidth:width,codedHeight:height})).supported}catch{return false}
}
async function canDecodeHevc(){return canDecode('hev1.1.6.L120.90',1920,1080)}
class Emitter{constructor(){this.handlers={}}on(e,f){(this.handlers[e]??=[]).push(f);return this}emit(e,d){for(const f of this.handlers[e]||[])try{f(d)}catch{}}}
class CanvasEngine extends Emitter{
  constructor(stage,{live=true,onStats,audio}={}){
    super();this.name='canvas';this.label='Canvas (WebCodecs)';this.stage=stage;this.live=live;this.onStats=onStats;this.audioOpts=audio||null;
    this.canvas=document.createElement('canvas');this.canvas.className='ant-canvas';this.canvas.setAttribute('aria-label','Video');
    this.ctx=this.canvas.getContext('2d',{alpha:false,desynchronized:true});stage.append(this.canvas);
    this.frames=[];this.sources=new Set();this.paused=false;this.muted=!!audio?.muted;this.volume=audio?.volume??1;this.audioIssue=null;this.destroyed=false;this.offset=0;this.duration=0;this.videoHeight=0;
    this.drawn=0;this.dropped=0;this._raf=this._raf.bind(this);
    // Diagnostics: what the gateway answered, what was decoded, and every decoder error.
    this.diag={requests:[],errors:[],decoded:0,audioDecoded:0,video:null,audio:null,timings:{}};
  }
  get currentTime(){return this.offset+Math.max(0,this.lastPts||0)}
  async load(url,{start=0}={}){
    if(!supported())throw Object.assign(Error('WebCodecs is not available in this browser'),{code:'CODEC_UNSUPPORTED'});
    if(!root.AntFmp4)throw Error('fMP4 demuxer missing');
    // Gateway audio tap (output C): a fresh token per stream; old gateways ignore &tap= (no X-Ant-Tap header).
    url=String(url).replace(/([?&])tap=[A-Za-z0-9_-]*&?/,'$1').replace(/[?&]$/,'');this.tapToken=null;this.diag.tap=null;
    if(this.audioOpts?.wantTap?.()&&root.AntCanvasAudio?.token){this.tapToken=root.AntCanvasAudio.token();url+=(url.includes('?')?'&':'?')+'tap='+this.tapToken}
    this.url=url;this.offset=start;this.abort=new AbortController();const gen=this.gen=(this.gen||0)+1;const stale=()=>this.destroyed||gen!==this.gen;
    const t0=performance.now();const req={at:Date.now(),status:null,headers:{},ms:null};this.diag.requests.push(req);if(this.diag.requests.length>6)this.diag.requests.shift();
    this.diag.timings={request:0};
    let response;
    try{response=await fetch(url,{signal:this.abort.signal,cache:'no-store',credentials:'omit'})}
    catch(e){if(e?.name==='AbortError')throw Object.assign(Error('aborted'),{aborted:true});req.error='network: '+(e?.message||e);throw Object.assign(Error('Could not reach the gateway stream ('+(e?.message||'network error')+')'),{code:'NETWORK'})}
    req.status=response.status;req.ms=Math.round(performance.now()-t0);this.diag.timings.headers=req.ms;
    for(const h of ANT_HEADERS){const v=response.headers.get(h);if(v)req.headers[h]=v}
    if(this.tapToken)this.diag.tap={requested:true,state:response.headers.get('x-ant-tap')||''};
    if(!response.ok){let msg='HTTP '+response.status,body={};try{body=await response.json();if(body.error)msg+=' · '+body.error;if(body.detail)msg+=' · '+body.detail;if(body.error==='transcoder_busy'&&body.max)msg+=' · '+body.active+'/'+body.max+' gateway streams in use'}catch{}
      msg='The stream didn’t start ('+msg+')';
      req.error=msg;throw Object.assign(Error(msg),{status:response.status,body,retryAfter:Number(response.headers.get('retry-after'))||0})}
    this.t0=t0;
    let ready_,fail_;const ready=new Promise((resolve,reject)=>{ready_=resolve;fail_=reject});this._ready=()=>{if(!stale())ready_()};this._fail=e=>{if(!stale())fail_(e)};const fail=this._fail;
    const demux=new root.AntFmp4.Demuxer({onInit:init=>{if(!stale()){this.diag.timings.init=Math.round(performance.now()-t0);this._init(init).catch(e=>{this.diag.errors.push(String(e?.message||e));fail(e)})}},onSamples:s=>{if(!stale())this._samples(s)}});
    const reader=this.reader=response.body.getReader();let firstByte=true;
    (async()=>{
      try{for(;;){const {value,done}=await reader.read();if(done||stale())break;if(firstByte){firstByte=false;this.diag.timings.firstByte=Math.round(performance.now()-t0)}demux.push(value);
        // Back-pressure: keep about two seconds of decoded/queued video
        while(!stale()&&(this.frames.length>50||(this.vdec?.decodeQueueSize||0)>40))await sleep(20);}
        if(!stale()){this.ended=true;if(!this.drawn)fail(Error('The stream ended before any video arrived'));else this.emit('ended')}
      }catch(e){if(!stale()){this.diag.errors.push('stream: '+String(e?.message||e));fail(e);this.emit('error',e)}}
    })();
    if(!this.rafStarted){this.rafStarted=true;requestAnimationFrame(this._raf)}
    return ready;
  }
  async _init(init){
    const tracks=[...init.tracks.values()];const v=tracks.find(t=>t.kind==='video'),a=tracks.find(t=>t.kind==='audio');
    if(!v||!v.codec)throw Object.assign(Error('No decodable video track'),{code:'CODEC_UNSUPPORTED'});
    this.vtrack=v;this.atrack=a;this.videoHeight=v.height;
    const vconfig={codec:v.codec,codedWidth:v.width,codedHeight:v.height,description:v.description,hardwareAcceleration:'no-preference',optimizeForLatency:this.live};
    const sup=await VideoDecoder.isConfigSupported(vconfig).catch(e=>({supported:false,error:String(e?.message||e)}));
    this.diag.video={codec:v.codec,width:v.width,height:v.height,configSupported:!!sup.supported,...(sup.error?{configError:sup.error}:{})};
    this.diag.audio=a?{codec:a.codec||'unknown',sampleRate:a.sampleRate,channels:a.channels}:null;
    if(!sup.supported)throw Object.assign(Error('This browser cannot decode '+v.codec+' with WebCodecs'),{code:'CODEC_UNSUPPORTED'});
    this.vdec=new VideoDecoder({output:f=>{if(this.destroyed){f.close();return}this.diag.decoded++;this.frames.push(f)},error:e=>{this.diag.errors.push('VideoDecoder: '+(e?.name?e.name+' ':'')+String(e?.message||e));this.emit('error',e);this._fail?.(e)}});
    this.vdec.configure(vconfig);
    this.audioIssue=null;
    if(a&&a.codec)await this._initAudio(a);
    this.emit('loadedmetadata',{width:v.width,height:v.height,codec:v.codec,audio:a?.codec||null});
  }
  // Audio: pick the decode path (web/canvas-audio.js), build gain → output (destination or Tesla's <audio> sink).
  async _initAudio(a){
    const A=root.AntCanvasAudio;const d=this.diag.audio;
    if(!A){this.audioIssue='canvas audio module did not load';d.path='none';d.reason=this.audioIssue;return}
    const sup=await A.probe();d.support=sup;
    const choice=await A.choosePath(a,sup);d.path=choice.path;d.reason=choice.reason;
    if(choice.path==='none'){this.audioIssue=choice.reason;
      // The gateway's MP3 tap needs no decoding here, so output C can still give sound.
      // Auto also falls back to C here: it is the only route left that can make sound.
      if((this.audioOpts?.mode?.()==='network'||this.audioOpts?.auto?.())&&this._tapReady()){this.netActive=true;this.outMode='network';this.diag.audio.outputNote='no decoder for '+a.codec+' here, so the sound comes from the Pi (C)';this.audioIssue=null;this._startNet()}
      return}
    // One shared AudioContext (resumed by the player on every tap) so sound unlocks once per page, not per channel.
    const shared=this.audioOpts?.context?.()||null;const AC=root.AudioContext||root.webkitAudioContext;
    if(!shared&&!AC){this.audioIssue='this browser has no Web Audio';d.path='none';return}
    this.ownCtx=!shared;this.actx=shared||new AC({latencyHint:'playback'});
    this.gain=this.actx.createGain();this.gain.gain.value=this.muted?0:this.volume;
    this._buildOutput();
    // Running ⇄ suspended: drop queued audio and resync the audio clock to the picture.
    this._onState=()=>{this._stopSources();this.audioBase=null;this.emit('audiostate',this.actx?.state)};this.actx.addEventListener?.('statechange',this._onState);
    this.aout=new A.AudioOut(this.actx,this.gain,t=>this._mediaToCtx(t));
    const startAdts=why=>{
      if(!/^mp4a\.40\./.test(a.codec)||!sup.decodeAudioData){this.audioIssue=why;d.path='none';d.reason=why;return}
      this.adec=null;this.adts=new A.AdtsDecoder(this.actx,this.aout,a);d.path='decode-audio-data';d.reason=why+'; using Web Audio decodeAudioData';
    };
    if(choice.path==='decode-audio-data')startAdts(choice.reason.replace(/; using Web Audio decodeAudioData$/,''));
    else{
      try{
        this.adec=new AudioDecoder({output:x=>{this.diag.audioDecoded++;this._audio(x)},error:e=>{const m='AudioDecoder: '+String(e?.message||e);this.diag.errors.push(m);d.lastError=m;this.adec=null;startAdts('AudioDecoder failed ('+String(e?.message||e)+')');this.emit('audiostate',this.actx?.state)}});
        this.adec.configure(choice.config);
      }catch(e){startAdts('AudioDecoder.configure failed ('+String(e?.message||e)+')')}
    }
    if(this.actx.state!=='running')this.actx.resume().catch(()=>{});
  }
  // Connect gain to the output for the current mode (A unlock / B element / C network / D direct). Re-run by
  // setAudioOutput() to switch while the picture keeps playing.
  _buildOutput(){
    const o=this.audioOpts,d=this.diag.audio||{};
    try{this.gain?.disconnect()}catch{}try{this.comp?.disconnect()}catch{}this.comp=null;this._stopNet();this.netActive=false;
    let mode=o?.mode?.()||'direct';d.outputNote='';
    if(mode==='network'&&!this._tapReady()){d.outputNote='Network audio (C) unavailable: '+this._tapWhy()+'. Using A (Web Audio + quiet element) instead.';mode='unlock'}
    this.outMode=mode;
    if(!this.actx||!this.gain){if(mode==='network'){this.netActive=true;this._startNet()}return}
    let node=null;try{node=o?.output?.(this.actx,mode)||null}catch(e){this.diag.errors.push('audio output: '+(e?.message||e))}
    node=node||this.actx.destination;
    const boost=o?.boost?.()||1;
    if(boost>1&&mode!=='network'&&typeof this.actx.createDynamicsCompressor==='function'){
      // Louder, with a limiter so the boost can't clip.
      const c=this.actx.createDynamicsCompressor();try{c.threshold.value=-6;c.knee.value=0;c.ratio.value=20;c.attack.value=0.003;c.release.value=0.1}catch{}
      this.gain.connect(c);c.connect(node);this.comp=c;
    }else this.gain.connect(node);
    this.netActive=mode==='network';this._applyGain();
    if(this.netActive)this._startNet();
  }
  _tapReady(){return !!(this.diag.tap?.state==='mp3'&&root.AntCanvasAudio?.tapUrls?.(this.url,this.tapToken))}
  _tapWhy(){const t=this.diag.tap;if(!t)return 'this stream was started without the audio tap (pick C, then reload the channel)';
    if(!t.state)return 'the Pi gateway has no audio tap yet (rebuild the Pi with this update)';
    return {'off:no-audio':'the channel has no audio track','off:disabled':'AUDIO_TAP=0 on the Pi','off:probe-failed':'the gateway could not check the stream for audio','off:no-mp3-encoder':'the Pi’s ffmpeg has no MP3 encoder (libmp3lame)'}[t.state]||t.state}
  _startNet(at){
    const A=root.AntCanvasAudio,U=A?.tapUrls?.(this.url,this.tapToken);if(!U||!this.audioOpts?.startNetwork)return;
    const now=this._clock();const t=at??(now!=null?now:(this.frames[0]?this.frames[0].timestamp/1e6:0));
    const sub=A.token(10);this.net={sub,at:t,start:null,started:performance.now(),lastOk:performance.now(),restarts:(this.net?.restarts??this.netRestarts??-1)+1,U};this.netRestarts=this.net.restarts;
    this.audioOpts.startNetwork(U.audio(t,sub),t);
    // Where the gateway actually started this listener (it can differ from ?at= if that time had already left its buffer).
    let tries=0;const ask=()=>{if(this.net?.sub!==sub||this.destroyed)return;tries++;
      fetch(U.info(sub),{cache:'no-store',credentials:'omit'}).then(r=>r.ok?r.json():null).then(j=>{if(this.net?.sub!==sub)return;
        if(j&&j.start!=null){this.net.start=j.start;this.audioOpts.setNetStart?.(j.start)}else if(tries<8)setTimeout(ask,1000)}).catch(()=>{if(tries<8)setTimeout(ask,1500)})};
    setTimeout(ask,800);
  }
  _stopNet(){if(this.net){this.net=null;try{this.audioOpts?.stopNetwork?.()}catch{}}}
  // Network audio is the master clock in C: restart it if it dies, or if it falls far behind the queued picture.
  _netWatch(){
    const n=this.net;if(!n||this.paused)return;const t=performance.now();const nt=this.audioOpts?.netTime?.();
    if(nt!=null)n.lastOk=t;
    if(t-n.started<4000)return;
    const behind=nt!=null&&this.frames.length>=40&&this.frames[0].timestamp/1e6-nt>2.5;
    if(t-n.lastOk>5000||behind){const at=behind?this.frames[0].timestamp/1e6:undefined;this.diag.audio&&(this.diag.audio.netNote=(behind?'network audio was behind the picture':'network audio stopped')+', restarted');this._startNet(at)}
  }
  setAudioOutput(){
    if(this.destroyed)return false;this._stopSources();this.audioBase=null;this._buildOutput();
    if(this.actx&&this.actx.state!=='running')this.actx.resume().catch(()=>{});
    this.emit('audiostate',this.actx?.state);return true;
  }
  _mediaToCtx(t){
    if(this.destroyed||this.paused||this.base==null||!this.actx)return null;
    if(this.audioBase==null)this.audioBase={media:this._clock(),ctx:this.actx.currentTime};
    return this.audioBase.ctx+(t-this.audioBase.media);
  }
  _samples(samples){
    if(this.destroyed||!this.vdec)return;
    for(const s of samples){
      const ts=Math.round(s.pts/s.timescale*1e6),dur=Math.round(s.duration/s.timescale*1e6);
      if(s.kind==='video'){
        if(!this.gotKey&&!s.key)continue;this.gotKey=true;
        if(this.vdec.state!=='configured')continue;
        this.vdec.decode(new EncodedVideoChunk({type:s.key?'key':'delta',timestamp:ts,duration:dur,data:s.data}));
      }else if(s.kind==='audio'){
        if(this.adec&&this.adec.state==='configured')this.adec.decode(new EncodedAudioChunk({type:'key',timestamp:ts,duration:dur,data:s.data}));
        else if(this.adts&&!this.netActive&&this.actx?.state==='running'&&!this.paused){this.diag.audioDecoded++;this.adts.push(s.data,s.pts/s.timescale)}
      }
    }
  }
  _clock(){
    // Media time in seconds. Audio clock when audio runs, otherwise a wall clock.
    if(this.base==null)return null;
    if(this.netActive){const nt=this.audioOpts?.netTime?.();if(nt!=null)return nt}
    if(this.actx&&this.actx.state==='running'&&this.audioBase!=null)return this.audioBase.media+(this.actx.currentTime-this.audioBase.ctx);
    return this.base.media+(performance.now()-this.base.wall)/1000;
  }
  _audio(d){
    // Never queue audio on a suspended context: it would all play late, at once, when sound unlocks.
    if(this.destroyed||this.netActive||!this.actx||this.actx.state!=='running'||this.paused||!this.aout){d.close();return}
    const t=d.timestamp/1e6,rate=d.sampleRate;
    try{const r=root.AntCanvasAudio.planes(d);if(r.converted&&!this.diag.audio.conversion)this.diag.audio.conversion=r.converted;this.aout.push(r.planes,rate,t)}
    catch(e){const m='audio copy: '+String(e?.message||e);if(this.diag.audio&&this.diag.audio.lastError!==m){this.diag.audio.lastError=m;this.diag.errors.push(m)}}
    d.close();
  }
  _raf(){
    if(this.destroyed)return;
    requestAnimationFrame(this._raf);
    if(this.netActive){const t=performance.now();if(!(t-(this._lastWatch||0)<1000)){this._lastWatch=t;this._netWatch()}}
    if(this.paused||!this.frames.length){if(!this.paused&&this.drawn&&performance.now()-(this.lastPaint||0)>1500&&!this.waiting){this.waiting=true;this.emit('waiting')}return}
    if(this.base==null){const f=this.frames[0];this.base={media:f.timestamp/1e6,wall:performance.now()+(this.live?250:0)};}
    const now=this._clock();
    let frame=null;
    while(this.frames.length&&this.frames[0].timestamp/1e6<=now+0.008){if(frame){frame.close();this.dropped++}frame=this.frames.shift()}
    if(!frame){
      // Far behind (e.g. a stall): resync the clock to the next frame instead of waiting.
      if(this.frames[0].timestamp/1e6-now>2&&!(this.netActive&&this.audioOpts?.netTime?.()!=null)){this.base=null;this.audioBase=null}
      return;
    }
    if(this.canvas.width!==frame.displayWidth||this.canvas.height!==frame.displayHeight){this.canvas.width=frame.displayWidth;this.canvas.height=frame.displayHeight}
    this.ctx.drawImage(frame,0,0,this.canvas.width,this.canvas.height);
    this.lastPts=frame.timestamp/1e6;frame.close();this.drawn++;this.lastPaint=performance.now();
    if(this.waiting){this.waiting=false;this.emit('playing')}
    if(this.drawn===1){if(this.t0)this.diag.timings.firstFrame=Math.round(performance.now()-this.t0);this._ready?.();this.emit('playing')}
    if(this.drawn%60===0)this.emit('timeupdate');
  }
  play(){if(!this.paused)return Promise.resolve();this.paused=false;
    if(this.live&&this.url){// Live: pausing drops behind, so jump back to live.
      const url=this.url;this._teardown(false);this.paused=false;return this.load(url).then(()=>this.emit('play'))}
    this.base=null;this.audioBase=null;this.actx?.resume().catch(()=>{});this.emit('play');return Promise.resolve()}
  pause(){this.paused=true;this._stopSources();this.audioBase=null;this._stopNet();if(this.ownCtx)this.actx?.suspend().catch(()=>{});this.emit('pause')}
  // Sound can't play yet: the AudioContext is suspended, or Tesla's <audio> sink is paused (needs a tap).
  get audioBlocked(){if(this.paused)return false;if(this.netActive)return !!this.audioOpts?.sinkBlocked?.();return !!(this.actx&&(this.actx.state!=='running'||this.audioOpts?.sinkBlocked?.()))}
  _applyGain(){try{if(this.netActive)this.audioOpts?.applyNet?.()}catch{}if(!this.gain)return;const g=this.netActive||this.muted?0:this.volume*(this.audioOpts?.boost?.()||1);try{this.gain.gain.setValueAtTime(g,this.actx.currentTime)}catch{this.gain.gain.value=g}}
  setMuted(m){this.muted=!!m;this._applyGain();if(!m&&this.actx&&this.actx.state!=='running')this.actx.resume().catch(()=>{})}
  setVolume(v){this.volume=Math.min(1,Math.max(0,Number(v)||0));this._applyGain()}
  _stopSources(){this.aout?.stop()}
  _teardown(removeCanvas){
    try{this.abort?.abort()}catch{}
    try{this.reader?.cancel().catch(()=>{})}catch{}
    for(const f of this.frames)try{f.close()}catch{};this.frames=[];
    try{this.vdec&&this.vdec.state!=='closed'&&this.vdec.close()}catch{}
    try{this.adec&&this.adec.state!=='closed'&&this.adec.close()}catch{}
    this._stopSources();this._stopNet();this.netActive=false;try{this.gain?.disconnect()}catch{}try{this.comp?.disconnect()}catch{}this.comp=null;
    try{if(this._onState)this.actx?.removeEventListener?.('statechange',this._onState)}catch{}
    try{if(this.ownCtx)this.actx?.close()}catch{}
    try{this.adts?.close()}catch{}
    this.vdec=this.adec=this.adts=this.aout=this.actx=this.gain=this._onState=null;this.base=this.audioBase=null;this.gotKey=false;this.drawn=0;
    if(removeCanvas)this.canvas.remove();
  }
  stats(){return {...this.diag,drawn:this.drawn,dropped:this.dropped,queued:this.frames.length,decodeQueue:this.vdec?.decodeQueueSize||0,videoDecoder:this.vdec?.state||'none',audioDecoder:this.adec?.state||'none',audioContext:this.actx?.state||'none',audioIssue:this.audioIssue,audioOut:this.aout?{...this.aout.stats}:null,audioAdts:this.adts?{...this.adts.stats}:null,audioCtxInfo:this.actx?{state:this.actx.state,sampleRate:this.actx.sampleRate,baseLatency:this.actx.baseLatency,outputLatency:this.actx.outputLatency}:null,audioSink:this.audioOpts?.sinkInfo?.()||(this.actx?{kind:'destination'}:null),gainValue:this.gain?this.gain.gain.value:null,muted:this.muted,volume:this.volume,audioOutMode:this.outMode||null,tap:this.diag.tap,net:this.net?{at:this.net.at,start:this.net.start,restarts:this.net.restarts,clock:this.audioOpts?.netTime?.()??null,video:this._clock()}:null}}
  destroy(){this.destroyed=true;this._teardown(true);try{this.audioOpts?.pauseSink?.()}catch{}}
}
root.AntCanvasEngine={CanvasEngine,supported,supportReason,canDecode,canDecodeHevc};
})(typeof globalThis!=='undefined'?globalThis:window);
