/* Ant Streams — playback Diagnostics panel.
   Shows browser capabilities, Pi gateway capabilities (/health), session initialization, engine selection,
   skipped engines with reasons, every attempt's fallback reason (error text, HTTP status, timings, gateway headers)
   and live decoder state. Opens from the player's ⓘ chip, the engine menu, Settings, or xtream.html#diagnostics.
   Works on desktop, iPhone/iPad Safari and the Tesla browser; "Copy report" puts a plain-text copy on the clipboard
   (or in a selectable box when the clipboard is blocked). The report never contains stream tickets or session ids. */
(function(root){
'use strict';
const doc=root.document;
const CSS=`
.antd-shade{position:fixed;inset:0;z-index:2147483000;background:rgba(0,0,0,.62);display:flex;justify-content:center;align-items:stretch;padding:max(12px,env(safe-area-inset-top)) max(12px,env(safe-area-inset-right)) max(12px,env(safe-area-inset-bottom)) max(12px,env(safe-area-inset-left));box-sizing:border-box}
.antd{background:#121214;color:#F4F4F5;width:100%;max-width:820px;border-radius:18px;display:flex;flex-direction:column;overflow:hidden;box-shadow:0 20px 60px rgba(0,0,0,.6);font:15px/1.45 Barlow,system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;-webkit-text-size-adjust:100%}
.antd-head{display:flex;align-items:center;gap:8px;padding:12px 14px;border-bottom:1px solid #26262A;flex-wrap:wrap}
.antd-head h2{margin:0 auto 0 4px;font-size:19px;font-weight:700}
.antd button{font:inherit;font-weight:700;border:0;border-radius:12px;min-height:48px;min-width:48px;padding:0 16px;background:#232327;color:#fff;cursor:pointer;touch-action:manipulation}
.antd-actions{display:flex;flex-wrap:wrap;gap:8px;margin-top:8px}
.antd button:focus-visible{outline:3px solid #60A5FA;outline-offset:2px}
.antd button.antd-primary{background:var(--accent,#F43F3F)}
.antd-body{overflow:auto;-webkit-overflow-scrolling:touch;overscroll-behavior:contain;padding:6px 16px 22px;flex:1}
.antd-sec{margin:14px 0 4px}
.antd-sec h3{font-size:13px;letter-spacing:.08em;text-transform:uppercase;color:#A1A1AA;margin:0 0 6px}
.antd-row{display:grid;grid-template-columns:minmax(120px,38%) 1fr;gap:4px 12px;padding:8px 0;border-bottom:1px solid #1E1E22;align-items:start}
.antd-row>span:first-child{color:#A1A1AA}
.antd-row>span:last-child{word-break:break-word;overflow-wrap:anywhere}
.antd-ok{color:#4ADE80}.antd-warn{color:#FBBF24}.antd-bad{color:#F87171}
.antd-summary{border-radius:12px;background:#1A1A1D;padding:12px 14px;margin-top:10px}
.antd-summary p{margin:4px 0}
.antd-note{color:#A1A1AA;font-size:13px}
.antd-text{width:100%;min-height:220px;box-sizing:border-box;background:#0B0B0C;color:#E4E4E7;border:1px solid #333;border-radius:10px;font:12px/1.4 ui-monospace,Menlo,Consolas,monospace;padding:10px;margin-top:10px}
.antd-toast{margin-left:4px;font-size:14px;color:#4ADE80}
@media (max-width:560px){.antd-shade{padding:0}.antd{border-radius:0;max-width:none}.antd-row{grid-template-columns:1fr}.antd-row>span:first-child{font-size:13px}.antd-head h2{flex-basis:100%;margin:0 0 4px 2px}}
body.tesla-lite .antd,.antd.antd-tesla{font-size:17px}
body.tesla-lite .antd button,.antd.antd-tesla button{min-height:58px;padding:0 22px;font-size:17px}
`;
const ENGINE={native:'Native',hlsjs:'HLS.js',mpegts:'MPEG-TS',canvas:'Canvas (WebCodecs)',compatible:'Compatible'};
const VIDEO_CONFIGS=[
  ['H.264 Baseline 720p','avc1.42E01F',1280,720],['H.264 Main 720p','avc1.4D401F',1280,720],['H.264 High 720p','avc1.64001F',1280,720],
  ['H.264 High 1080p','avc1.640028',1920,1080],['H.264 High 1080p60 (L4.2)','avc1.64002A',1920,1080],
  ['HEVC Main 1080p','hev1.1.6.L120.90',1920,1080],['HEVC Main 4K','hvc1.1.6.L150.90',3840,2160]];
const yes=(b,ok='yes',no='no')=>b?ok:no;
const withTimeout=(p,ms)=>Promise.race([p,new Promise(r=>setTimeout(()=>r({timeout:true}),ms))]);
// Never show stream tickets / session ids; shorten the private tailnet name.
function scrub(text){
  return String(text??'').replace(/\/(media|compatible|iptv\/stream|iptv\/api|iptv\/epg|iptv\/trending|api\/movies|api\/series|api\/downloads)\/[A-Za-z0-9_-]+(\/[A-Za-z0-9_-]+)?/g,'/$1/…')
    .replace(/([?&](cid|username|password|token|access_token)=)[^&\s]+/gi,'$1…')
    .replace(/\b([a-z0-9-]+)\.([a-z0-9-]+)\.ts\.net\b/gi,'$1.<tailnet>.ts.net');
}
async function browserInfo(){
  const nav=root.navigator||{};const P=root.AntPlayer;const v=doc.createElement('video');
  const out={
    userAgent:nav.userAgent||'',tesla:!!P?.isTesla?.(),teslaMode:!!doc.body?.classList.contains('tesla-lite'),
    secureContext:!!root.isSecureContext,crossOriginIsolated:!!root.crossOriginIsolated,pageProtocol:root.location?.protocol||'',
    mse:typeof root.MediaSource==='function',managedMediaSource:typeof root.ManagedMediaSource==='function',
    videoDecoder:typeof root.VideoDecoder==='function',audioDecoder:typeof root.AudioDecoder==='function',encodedVideoChunk:typeof root.EncodedVideoChunk==='function',
    offscreenCanvas:typeof root.OffscreenCanvas==='function',webAudio:!!(root.AudioContext||root.webkitAudioContext),
    nativeHls:v.canPlayType?.('application/vnd.apple.mpegurl')||'',
    audioContext:P?.audio?.ctx?.state||'not created yet',
    screen:(root.screen?.width||0)+'×'+(root.screen?.height||0)+' @'+(root.devicePixelRatio||1)+'x · window '+(root.innerWidth||0)+'×'+(root.innerHeight||0),
    canvasEngineReason:root.AntCanvasEngine?.supportReason?.()||'',
    configs:[],aac:null,mseTypes:{},audio:null,audioOutMode:P?.audio?.outputMode||'auto'
  };
  try{out.audio=await root.AntCanvasAudio?.probe?.()}catch{}
  const MS=root.MediaSource||root.ManagedMediaSource;
  if(MS?.isTypeSupported)for(const [k,t] of [['H.264+AAC fMP4','video/mp4; codecs="avc1.640028,mp4a.40.2"'],['MPEG-TS (H.264)','video/mp2t; codecs="avc1.640028,mp4a.40.2"']])try{out.mseTypes[k]=MS.isTypeSupported(t)}catch{out.mseTypes[k]=false}
  if(out.videoDecoder&&out.secureContext){
    out.configs=await Promise.all(VIDEO_CONFIGS.map(async([label,codec,w,h])=>{
      try{const r=await withTimeout(root.VideoDecoder.isConfigSupported({codec,codedWidth:w,codedHeight:h}),3000);return {label,codec,supported:r.timeout?'timeout':!!r.supported}}
      catch(e){return {label,codec,supported:false,error:String(e?.message||e)}}}));
  }
  if(out.audioDecoder&&out.secureContext){
    try{const r=await withTimeout(root.AudioDecoder.isConfigSupported({codec:'mp4a.40.2',sampleRate:48000,numberOfChannels:2}),3000);out.aac=r.timeout?'timeout':!!r.supported}catch(e){out.aac=false}
  }
  return out;
}
function gatewayOrigin(){
  const a=root.__antApi?.iptv?.origin||root.__antGateway?.origin;if(a)return a;
  const raw=doc.getElementById('gateway')?.value?.trim();if(!raw)return '';
  try{const u=new URL(raw);return u.protocol==='https:'?u.origin:''}catch{return ''}
}
async function gatewayInfo(){
  const origin=gatewayOrigin();if(!origin)return {origin:'',error:'No Pi gateway address is set (Settings → gateway).'};
  const t0=performance.now();
  try{
    const r=await fetch(origin+'/health',{cache:'no-store',credentials:'omit',signal:AbortSignal.timeout?.(10000)});
    const ms=Math.round(performance.now()-t0);let health=null;try{health=await r.json()}catch{}
    return {origin,status:r.status,ms,health};
  }catch(e){return {origin,error:'Could not reach '+origin+'/health ('+(e?.message||e)+')',ms:Math.round(performance.now()-t0)}}
}
function gatewayVerdicts(g,selfUsing=false){
  const h=g.health;const out=[];if(!h)return out;
  const eng=Array.isArray(h.engines)?h.engines:[];
  out.push(eng.includes('fmp4')?['ok','fMP4 route for Canvas is available']:['bad','No fMP4 route: the Pi runs gateway code from before PR #15 — Canvas and MPEG-TS cannot work. Rebuild the Pi.']);
  if(!h.version)out.push(['warn','Gateway is older than the diagnostics update (no version, transcode counts or stream hand-over). Rebuild the Pi to get the MAX_TRANSCODES fixes.']);
  out.push(Array.isArray(h.features)&&h.features.includes('audio_tap')?['ok','Gateway audio tap is available (Canvas audio output C).']:['warn','Gateway has no audio tap yet: Canvas audio output C (network audio for the Tesla) needs the Pi rebuilt with this update.']);
  const t=h.transcodes;if(t&&t.max){const full=t.active>=t.max;const mine=selfUsing&&full&&t.active<=1;out.push([full&&!mine?'warn':'ok','Live streams in use on the Pi: '+t.active+' of '+t.max+(mine?' (this page’s stream)':full?' (all busy: another device or tab holds the slot; Canvas and MPEG-TS will get HTTP 429 until it stops)':'')])}
  return out;
}
function row(k,v,cls,actions){const r=doc.createElement('div');r.className='antd-row';const a=doc.createElement('span');a.textContent=k;const b=doc.createElement('span');b.textContent=scrub(v);if(cls)b.className=cls;
  if(actions?.length){const w=doc.createElement('span');w.className='antd-actions';for(const x of actions){const bt=btn(x.label,x.active?'antd-primary':'',()=>{x.fn();setTimeout(()=>open?.refresh?.(),300)});bt.setAttribute('aria-pressed',String(!!x.active));if(x.title)bt.title=x.title;w.append(bt)}b.append(doc.createElement('br'),w)}
  r.append(a,b);return r}
function section(title){const s=doc.createElement('section');s.className='antd-sec';const h=doc.createElement('h3');h.textContent=title;s.append(h);return s}
const fmtTime=t=>t?new Date(t).toLocaleTimeString():'';
const ms=v=>v==null?'—':v+' ms';
function liveStats(run){try{return run?.live?.stats?.()||null}catch{return null}}
// ---------- model → plain lines (used for both the panel and the copied report) ----------
function model(b,g){
  const P=root.AntPlayer,d=P?.diag||{};const run=d.current;const S=[];
  const add=(title,rows)=>S.push({title,rows});
  // Summary
  const sum=[];
  if(!b.secureContext)sum.push(['bad','This page is not a secure (HTTPS) context, so WebCodecs (Canvas) is hidden by the browser.']);
  else if(!b.videoDecoder)sum.push(['bad','This browser has no WebCodecs VideoDecoder: Canvas cannot run here.']);
  else{const h=b.configs.find(c=>c.codec==='avc1.640028');sum.push(h&&h.supported===true?['ok','WebCodecs can decode H.264 High 1080p.']:['warn','WebCodecs is present but H.264 High 1080p was not reported as supported.'])}
  if(g.error)sum.push(['bad',g.error]);else if(g.health)sum.push(...gatewayVerdicts(g,!!(run&&['canvas','mpegts'].includes(run.chosen)&&run.live)));
  if(d.session){sum.push(d.session.ok?(d.session.iptv_session?['ok','Connected ('+d.session.via+') with a gateway IPTV session.']:['warn','Connected ('+d.session.via+') without a gateway IPTV session: Canvas and MPEG-TS are skipped.']):['bad','Last connect failed: '+d.session.error])}
  if(run){
    const canvasSkip=run.skipped.find(x=>x.name==='canvas');const canvasTry=run.attempts.find(x=>x.engine==='canvas');
    if(canvasSkip)sum.push(['warn','Canvas was skipped: '+canvasSkip.reason]);
    else if(canvasTry&&!canvasTry.ok&&canvasTry.error)sum.push(['bad','Canvas failed: '+canvasTry.error]);
    else if(run.chosen==='canvas')sum.push(['ok','Playing with Canvas.']);
    if(run.chosen==='canvas'){const s2=liveStats(run);const A=s2?.audio;if(s2?.audioOutMode==='network'&&!s2?.audioSink?.elementPaused)sum.push([s2?.net?.clock!=null?'ok':'warn','Canvas audio: network <audio> from the Pi (C)'+(s2?.net?.clock!=null?'':' — not playing yet')]);else if(A?.path==='none')sum.push(['bad','Canvas has no sound: '+(A.reason||s2.audioIssue)]);else if(s2?.audioSink?.elementPaused||(s2?.audioOutMode!=='network'&&s2?.audioContext==='suspended'))sum.push(['warn','Canvas sound is waiting for a tap (Tap for sound).']);else if(s2?.audioOutMode==='network')sum.push([s2?.net?.clock!=null?'ok':'warn','Canvas audio: network <audio> from the Pi (C)'+(s2?.net?.clock!=null?'':' — not playing yet')]);else if(s2?.muted)sum.push(['warn','Sound is muted.']);else if(A?.path)sum.push([s2?.audioOut?.buffers?'ok':'warn','Canvas audio: '+A.path+(s2?.audioOut?.buffers?'':' — nothing played yet')])}
    if(run.forcedUnavailable)sum.push(['warn','Your engine choice ('+ENGINE[run.forcedUnavailable.name]+') can’t be used here: '+run.forcedUnavailable.reason]);
  }else sum.push(['note','No channel played yet on this page. Play a channel, then reopen Diagnostics.']);
  add('Summary',sum.map(([c,t])=>({k:'',v:t,c})));
  // Playback
  if(run){
    const r=[{k:'Channel',v:run.channel+' · '+fmtTime(run.at)},{k:'Engine preference',v:run.preference==='auto'?'Auto':(ENGINE[run.preference]||run.preference)},
      {k:'Ladder',v:(run.tesla?'Tesla order: ':'Default order: ')+run.ladder.map(x=>ENGINE[x]).join(' → ')},
      {k:'Tried in order',v:run.order.length?run.order.map(x=>ENGINE[x]).join(' → '):'none'},
      {k:'Chosen engine',v:run.chosen?ENGINE[run.chosen]:run.result==='connecting'?'connecting…':'none',c:run.chosen?'antd-ok':run.result==='connecting'?'':'antd-bad'},
      {k:'Result',v:run.result+(run.stopError?' · '+run.stopError:'')},
      {k:'Gateway sources',v:'HLS '+yes(run.sources.hls)+' · MPEG-TS '+yes(run.sources.ts)+' · fMP4 '+yes(run.sources.fmp4)+(run.sources.why?' · '+run.sources.why:'')},
      {k:'HEVC requested',v:yes(run.hevc)}];
    add('Engine selection',r);
    add('Skipped engines',run.skipped.length?run.skipped.map(x=>({k:ENGINE[x.name],v:x.reason,c:'antd-warn'})):[{k:'',v:'None skipped'}]);
    const att=[];
    for(const a of run.attempts){
      att.push({k:ENGINE[a.engine],v:a.ok?'played after '+ms(a.ms):a.error?('failed after '+ms(a.ms)+': '+a.error):'in progress…',c:a.ok?'antd-ok':a.error?'antd-bad':''});
      const st=a.stats||(a.ok||!a.error?liveStats(run):null);
      if(a.engine==='canvas'&&st){
        for(const q of st.requests||[])att.push({k:'  fMP4 request',v:'HTTP '+(q.status??'—')+' in '+ms(q.ms)+(q.error?' · '+q.error:'')+(Object.keys(q.headers||{}).length?' · '+Object.entries(q.headers).map(([h,v])=>h+': '+v).join(', '):'')});
        if(st.timings)att.push({k:'  Timings',v:'headers '+ms(st.timings.headers)+' · first byte '+ms(st.timings.firstByte)+' · init '+ms(st.timings.init)+' · first frame '+ms(st.timings.firstFrame)});
      }
    }
    add('Attempts and fallback reasons',att.length?att:[{k:'',v:'No engine was attempted.'}]);
    // Decoding
    const live=run.chosen?liveStats(run):null;const st=live||run.attempts.slice().reverse().find(a=>a.stats)?.stats;
    const dec=[];
    if(st&&st.requests){
      dec.push({k:'Video codec',v:st.video?st.video.codec+' '+st.video.width+'×'+st.video.height+' · decoder config '+(st.video.configSupported?'supported':'NOT supported')+(st.video.configError?' ('+st.video.configError+')':''):'not seen yet'});
      dec.push({k:'Frames',v:'decoded '+st.decoded+' · drawn '+st.drawn+' · dropped '+st.dropped+' · queued '+st.queued+' · decode queue '+st.decodeQueue});
      dec.push({k:'Decoders',v:'video '+st.videoDecoder+' · audio '+st.audioDecoder});
      dec.push({k:'Decoder errors',v:st.errors?.length?st.errors.join(' | '):'none',c:st.errors?.length?'antd-bad':'antd-ok'});
    }else if(st){
      dec.push({k:'Video',v:(st.videoWidth||0)+'×'+(st.videoHeight||0)+' · readyState '+st.readyState+' · network '+st.networkState});
      if(st.framesDecoded!=null)dec.push({k:'Frames',v:'decoded '+st.framesDecoded+' · dropped '+st.framesDropped});
      dec.push({k:'Media error',v:st.mediaError||'none',c:st.mediaError?'antd-bad':'antd-ok'});
      dec.push({k:'Audio',v:(st.muted?'muted':'volume '+Math.round((st.volume||0)*100)+'%')});
    }else dec.push({k:'',v:'No decoder information yet.'});
    add('Decoding',dec);
    if(st&&st.requests)add('Audio',audioRows(st,b));
    if(d.history?.length>1)add('Earlier plays',d.history.slice(1).map(h=>({k:fmtTime(h.at),v:h.channel+' · '+(h.chosen?ENGINE[h.chosen]:h.result)+(h.attempts.filter(a=>a.error).length?' · '+h.attempts.filter(a=>a.error).map(a=>ENGINE[a.engine]+': '+a.error).join(' · '):'')})));
  }
  // Session
  const s=d.session;
  add('Session initialization',s?[{k:'Connected via',v:s.via+' · '+fmtTime(s.at)},{k:'Connect status',v:s.ok?'ok':'failed: '+s.error,c:s.ok?'antd-ok':'antd-bad'},{k:'IPTV session',v:yes(s.iptv_session,'present','missing'),c:s.iptv_session?'antd-ok':'antd-warn'},...(s.channels!=null?[{k:'Channels',v:String(s.channels)}]:[])]:[{k:'',v:'Not connected on this page yet.'}]);
  // Gateway
  const gw=[{k:'Gateway',v:g.origin||'not set'}];
  if(g.error)gw.push({k:'/health',v:g.error,c:'antd-bad'});
  else if(g.health){const h=g.health;
    gw.push({k:'/health',v:'HTTP '+g.status+' in '+ms(g.ms)});
    gw.push({k:'Version',v:(h.version||'older than 2026.11.28 (no version field)')+(h.commit?' · '+h.commit:'')});
    gw.push({k:'Engines',v:(h.engines||[]).join(', ')||'none (pre-PR #15 gateway)'});
    gw.push({k:'Features',v:['iptv','m3u','epg','multi_provider','downloads','trending'].filter(k=>h[k]).join(', ')+(h.features?.length?' · '+h.features.join(', '):'')});
    if(h.transcodes)gw.push({k:'Live streams (MAX_TRANSCODES)',v:h.transcodes.active+' active of '+h.transcodes.max+(h.transcodes.waiting?' · '+h.transcodes.waiting+' waiting':'')});
    if(h.transcode)gw.push({k:'Conversion',v:'transcode '+(h.transcode.allowed?'allowed':'disabled')+' · if the format check fails: '+h.transcode.probe_fail});
  }
  add('Pi gateway',gw);
  // Browser
  add('Browser capabilities',[
    {k:'User agent',v:b.userAgent},{k:'Tesla detected',v:yes(b.tesla)+(b.teslaMode?' · Tesla Mode on':'')},
    {k:'Secure context',v:yes(b.secureContext)+' ('+b.pageProtocol+')',c:b.secureContext?'antd-ok':'antd-bad'},
    {k:'Cross-origin isolated',v:yes(b.crossOriginIsolated)+' (not needed)'},
    {k:'MSE / ManagedMediaSource',v:yes(b.mse)+' / '+yes(b.managedMediaSource)},
    {k:'MSE types',v:Object.entries(b.mseTypes).map(([k,v])=>k+' '+yes(v)).join(' · ')||'n/a'},
    {k:'Native HLS (canPlayType)',v:b.nativeHls||'no'},
    {k:'VideoDecoder / AudioDecoder / EncodedVideoChunk',v:yes(b.videoDecoder)+' / '+yes(b.audioDecoder)+' / '+yes(b.encodedVideoChunk),c:b.videoDecoder?'antd-ok':'antd-bad'},
    ...(b.canvasEngineReason?[{k:'Canvas engine',v:b.canvasEngineReason,c:'antd-bad'}]:[]),
    ...b.configs.map(c=>({k:c.label+' ('+c.codec+')',v:c.supported===true?'supported':c.supported==='timeout'?'no answer (timeout)':'not supported'+(c.error?' · '+c.error:''),c:c.supported===true?'antd-ok':'antd-warn'})),
    {k:'AAC (mp4a.40.2) AudioDecoder',v:b.aac==null?'n/a':b.aac===true?'supported':b.aac==='timeout'?'no answer (timeout)':'not supported',c:b.aac===true?'antd-ok':'antd-warn'},
    {k:'Web Audio · AudioContext',v:yes(b.webAudio)+' · '+b.audioContext},
    {k:'Canvas audio decoders',v:b.audio?'AAC '+yes(b.audio.aac)+' · Opus '+yes(b.audio.opus)+' · decodeAudioData(AAC) '+yes(b.audio.decodeAudioData):'n/a',c:b.audio&&(b.audio.aac||b.audio.opus||b.audio.decodeAudioData)?'antd-ok':'antd-warn'},
    {k:'Audio output mode',v:b.audioOutMode+(b.tesla?' (Tesla: hidden <audio> element)':'')},
    {k:'OffscreenCanvas',v:yes(b.offscreenCanvas)+' (not needed)'},
    {k:'Screen',v:b.screen}]);
  return S;
}
// Canvas audio: codec, chosen path and why, decoder support, output sink, AudioContext, buffers played, last error.
const P=()=>root.AntPlayer;
function audioRows(st,b){
  const A=st.audio,o=st.audioOut,x=st.audioAdts,c=st.audioCtxInfo,k=st.audioSink,sup=A?.support||b.audio||{};const r=[];
  const PATH={'webcodecs-aac':'WebCodecs AudioDecoder (AAC)','webcodecs-opus':'WebCodecs AudioDecoder (Opus)','decode-audio-data':'Web Audio decodeAudioData (AAC as ADTS)',none:'none — no sound'};
  r.push({k:'Audio codec',v:A?A.codec+' '+(A.sampleRate||'?')+' Hz '+(A.channels||'?')+' ch'+(st.requestedAudio?' · asked gateway for '+st.requestedAudio:''):'no audio track in the stream',c:A?'':'antd-warn'});
  if(A){
    r.push({k:'Audio path',v:(PATH[A.path]||A.path||'not chosen yet')+(A.reason?' — '+A.reason:''),c:A.path==='none'?'antd-bad':A.path?'antd-ok':''});
    r.push({k:'Decoder support',v:'AudioDecoder '+yes(sup.audioDecoder)+' · AAC '+yes(sup.aac)+' · Opus '+yes(sup.opus)+' · decodeAudioData(AAC) '+yes(sup.decodeAudioData)+(sup.errors?.length?' · '+sup.errors.join('; '):'')});
    if(A.conversion)r.push({k:'PCM conversion',v:A.conversion,c:'antd-warn'});
  }
  const OUT={unlock:'A · Web Audio → speakers + quiet <audio> loop (media focus)',element:'B · Web Audio → MediaStream → hidden <audio>',network:'C · network <audio> from the Pi (MP3 tap), picture follows it',direct:'D · Web Audio → speakers only'};
  const mode=st.audioOutMode||k?.mode;const elState=k&&k.elementSource&&k.elementSource!=='none'?' · <audio> '+(k.elementPaused?'PAUSED (tap for sound)':'playing')+' ('+k.elementSource+(k.elementTime?' · '+k.elementTime+' s':'')+(k.readyState!=null?' · ready '+k.readyState:'')+')':'';
  r.push({k:'Output',v:(mode?OUT[mode]||mode:'not created')+elState+(k?.lastError?' · element error: '+k.lastError:'')+' · setting '+(k?.setting||P()?.audio?.outputMode||'auto')+(A?.outputNote?' · '+A.outputNote:''),c:k?.elementPaused||A?.outputNote?'antd-warn':mode?'antd-ok':''});
  const t=st.tap;r.push({k:'Audio tap (C)',v:!t?'not requested for this stream':t.state==='mp3'?'available (MP3 from the same gateway stream; no extra provider connection or slot)':t.state?'off: '+t.state.replace(/^off:/,''):'gateway has no audio tap — rebuild the Pi with this update for C',c:t?.state==='mp3'?'antd-ok':t?'antd-warn':''});
  if(st.net)r.push({k:'Network audio',v:'asked at '+(st.net.at??0).toFixed(1)+' s · gateway started at '+(st.net.start!=null?st.net.start.toFixed(1)+' s':'…')+' · audio clock '+(st.net.clock!=null?st.net.clock.toFixed(1)+' s':'not playing yet')+' · picture '+(st.net.video!=null?st.net.video.toFixed(1)+' s':'…')+' · restarts '+(st.net.restarts||0)+(A?.netNote?' · '+A.netNote:''),c:st.net.clock!=null?'antd-ok':'antd-warn'});
  const set=P()?.audio?.outputMode||'auto';
  r.push({k:'Try output',v:'A = Web Audio + quiet <audio> · B = Web Audio via MediaStream <audio> · C = network <audio> from the Pi · D = Web Audio only. Tap one; only the sound restarts. Active: '+(set==='auto'?'Auto (now '+({unlock:'A',element:'B',network:'C',direct:'D'}[mode]||'?')+')':{unlock:'A',element:'B',network:'C',direct:'D'}[set]),actions:[['auto','Auto'],['unlock','A'],['element','B'],['network','C'],['direct','D']].map(([m,l])=>({label:l,active:set===m,title:OUT[m]||'Auto',fn:()=>P()?.setAudioOutput?.(m)}))});
  const boost=P()?.audio?.boost||1;
  r.push({k:'Boost',v:boost>1?'×'+boost+' with limiter (Web Audio routes A/B/D)':'off',actions:[1,2,4].map(x=>({label:x===1?'Off':'×'+x,active:boost===x,fn:()=>P()?.setAudioBoost?.(x)}))});
  r.push({k:'AudioContext',v:c?c.state+' · '+c.sampleRate+' Hz'+(c.baseLatency!=null?' · base latency '+Math.round(c.baseLatency*1000)+' ms':'')+(c.outputLatency?' · output latency '+Math.round(c.outputLatency*1000)+' ms':''):'not created',c:c&&c.state!=='running'?'antd-warn':c?'antd-ok':''});
  r.push({k:'Volume',v:(st.muted?'MUTED':'volume '+Math.round((st.volume??1)*100)+'%')+(st.gainValue!=null?' · gain '+Number(st.gainValue).toFixed(2):'')+(st.audioOutMode==='network'?' (Web Audio silenced: the sound comes from the network <audio>)':''),c:st.muted||st.volume===0?'antd-warn':''});
  r.push({k:'Audio packets',v:'received '+(st.audioDecoded||0)+(x?' · decodeAudioData chunks '+x.decodedChunks+(x.errors?' · errors '+x.errors:''):'')});
  r.push({k:'Played',v:o?o.buffers+' buffers · '+o.scheduledSec.toFixed(1)+' s scheduled · '+o.aheadSec.toFixed(2)+' s ahead · late '+o.late+' ('+o.lateSec.toFixed(1)+' s) · level '+(o.level?o.level.toFixed(3):'0 (silent)'):'nothing scheduled',c:o&&o.buffers?'antd-ok':'antd-warn'});
  const last=A?.lastError||x?.lastError||o?.lastError||st.audioIssue;
  r.push({k:'Last audio error',v:last||'none',c:last?'antd-bad':'antd-ok'});
  return r;
}
function reportText(S){
  const lines=['Ant Streams playback diagnostics · '+new Date().toISOString(),''];
  for(const s of S){lines.push('== '+s.title+' ==');for(const r of s.rows){const mark=r.c==='antd-bad'||r.c==='bad'?'[!] ':r.c==='antd-warn'||r.c==='warn'?'[?] ':'';lines.push(mark+(r.k?r.k.trim()+': ':'')+r.v)}lines.push('')}
  return scrub(lines.join('\n'));
}
// ---------- panel ----------
let open=null;
function ensureCss(){if(doc.getElementById('antd-css'))return;const st=doc.createElement('style');st.id='antd-css';st.textContent=CSS;doc.head.append(st)}
function btn(label,cls,fn){const b=doc.createElement('button');b.type='button';b.textContent=label;if(cls)b.className=cls;b.onclick=e=>{e.stopPropagation();fn(e)};return b}
async function copyReport(text,panel,toast){
  let ok=false;
  try{if(root.navigator?.clipboard?.writeText&&root.isSecureContext){await root.navigator.clipboard.writeText(text);ok=true}}catch{}
  let area=panel.querySelector('.antd-text');
  if(!area){area=doc.createElement('textarea');area.className='antd-text';area.readOnly=true;area.setAttribute('aria-label','Diagnostics report text');panel.querySelector('.antd-body').prepend(area)}
  area.value=text;
  if(!ok){area.focus();area.select();try{area.setSelectionRange(0,text.length)}catch{}try{ok=doc.execCommand('copy')}catch{}}
  toast.textContent=ok?'Copied ✓':'Select the text below and copy it';toast.className=ok?'antd-toast':'antd-toast antd-warn';
}
function close(){if(!open)return;open.unsub?.();clearInterval(open.timer);open.shade.remove();try{open.prevFocus?.focus?.()}catch{};open=null;if(root.location?.hash==='#diagnostics')try{history.replaceState(null,'',root.location.pathname+root.location.search)}catch{}}
async function openPanel(){
  if(!doc)return;ensureCss();if(open){open.refresh(true);return}
  const shade=doc.createElement('div');shade.className='antd-shade';
  const panel=doc.createElement('div');panel.className='antd'+(root.AntPlayer?.isTesla?.()?' antd-tesla':'');panel.setAttribute('role','dialog');panel.setAttribute('aria-modal','true');panel.setAttribute('aria-labelledby','antd-title');
  const head=doc.createElement('div');head.className='antd-head';const h=doc.createElement('h2');h.id='antd-title';h.textContent='Playback diagnostics';
  const toast=doc.createElement('span');toast.className='antd-toast';toast.setAttribute('role','status');toast.setAttribute('aria-live','polite');
  const body=doc.createElement('div');body.className='antd-body';body.tabIndex=0;
  const content=doc.createElement('div');body.append(content);
  let last=null,b=null,g=null;
  const render=()=>{if(!b||!g)return;const S=model(b,g);last=S;const frag=doc.createDocumentFragment();
    for(const s of S){const sec=section(s.title);if(s.title==='Summary'){const box=doc.createElement('div');box.className='antd-summary';for(const r of s.rows){const p=doc.createElement('p');p.textContent=scrub(r.v);p.className=r.c==='ok'?'antd-ok':r.c==='bad'?'antd-bad':r.c==='warn'?'antd-warn':'antd-note';box.append(p)}sec.append(box)}else for(const r of s.rows)sec.append(row(r.k,r.v,r.c,r.actions));frag.append(sec)}
    content.replaceChildren(frag)};
  const refresh=async(full)=>{if(full||!b){content.textContent='Checking browser and gateway…';[b,g]=await Promise.all([browserInfo(),gatewayInfo()])}render()};
  const copy=btn('Copy report','antd-primary',()=>{if(last)copyReport(reportText(last),panel,toast)});
  head.append(h,toast,btn('Refresh','',()=>refresh(true)),copy,btn('Close','',close));
  panel.append(head,body);shade.append(panel);
  // Keep taps and keys inside the panel away from the player (no pause/close/controls toggling).
  for(const ev of ['click','pointerdown','pointerup','touchend','dblclick'])shade.addEventListener(ev,e=>{e.stopPropagation();if(ev==='click'&&e.target===shade)close()});
  shade.addEventListener('keydown',e=>{e.stopPropagation();if(e.key==='Escape'){e.preventDefault();close()}});
  (doc.fullscreenElement||doc.webkitFullscreenElement||doc.body).append(shade);
  open={shade,refresh,prevFocus:doc.activeElement,unsub:root.AntPlayer?.diag?.on?.(()=>render()),timer:setInterval(()=>{if(root.AntPlayer?.diag?.current?.live)render()},1000)};
  head.querySelector('button:last-child').focus();
  await refresh(true);
}
const api={open:openPanel,close,get isOpen(){return !!open},scrub,model,reportText,browserInfo,gatewayInfo,gatewayVerdicts};
root.AntDiagnostics=api;
if(doc){const auto=()=>{if(root.location?.hash==='#diagnostics')openPanel()};if(doc.readyState==='loading')doc.addEventListener('DOMContentLoaded',auto);else setTimeout(auto,0);root.addEventListener?.('hashchange',auto)}
})(typeof globalThis!=='undefined'?globalThis:window);
