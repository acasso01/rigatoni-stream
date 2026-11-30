// IPTV relay helpers for the web player (Gigaplay-style playback).
// Everything here runs on the Pi. Provider credentials, M3U links and the TMDB key stay
// server-side; the browser only ever sees opaque /media/<session>/<key> tickets.
import {spawn as nodeSpawn} from 'node:child_process';
import {randomBytes} from 'node:crypto';

export const XTREAM_ACTIONS={
  get_live_categories:{},
  get_live_streams:{category_id:/^\d{1,20}$/},
  get_vod_categories:{},
  get_vod_streams:{category_id:/^\d{1,20}$/},
  get_vod_info:{vod_id:/^\d{1,20}$/},
  get_series_categories:{},
  get_series:{category_id:/^\d{1,20}$/},
  get_series_info:{series_id:/^\d{1,20}$/},
  get_short_epg:{stream_id:/^\d{1,20}$/,limit:/^\d{1,2}$/},
  get_simple_data_table:{stream_id:/^\d{1,20}$/}
};
export function xtreamQuery(search){
  const params=new URLSearchParams(search);const action=params.get('action');
  const allowed=Object.hasOwn(XTREAM_ACTIONS,action||'')?XTREAM_ACTIONS[action]:null;
  if(!allowed)throw Object.assign(Error('action_not_allowed'),{status:400});
  const out={action};
  for(const [key,value] of params){
    if(key==='action')continue;
    if(!Object.hasOwn(allowed,key)||!allowed[key].test(value))throw Object.assign(Error('invalid_parameter'),{status:400});
    out[key]=value;
  }
  return out;
}
const IMAGE_KEYS=new Set(['stream_icon','cover','cover_big','movie_image','logo','backdrop']);
const DROP_KEYS=new Set(['user_info','server_info','direct_source','password','username']);
// Remove anything that could carry credentials and swap artwork for opaque tickets.
export function sanitizeProviderJson(value,{secrets=[],register=null,depth=0}={}){
  if(depth>12)return null;
  const hasSecret=s=>secrets.some(x=>x&&s.includes(x));
  if(typeof value==='string'){if(hasSecret(value)||hasSecret(safeDecode(value)))return '';return value.length>8192?value.slice(0,8192):value}
  if(Array.isArray(value))return value.slice(0,200000).map(v=>sanitizeProviderJson(v,{secrets,register,depth:depth+1}));
  if(value&&typeof value==='object'){
    const out={};
    for(const [k,v] of Object.entries(value)){
      if(DROP_KEYS.has(k))continue;
      if(register&&(IMAGE_KEYS.has(k)||k==='backdrop_path')){
        const images=Array.isArray(v)?v:[v];const mapped=[];
        for(const img of images){if(typeof img!=='string'||!/^https?:\/\//i.test(img)){continue}try{mapped.push(register(new URL(img)))}catch{}}
        out[k]=Array.isArray(v)?mapped:(mapped[0]||'');continue;
      }
      out[k]=sanitizeProviderJson(v,{secrets,register,depth:depth+1});
    }
    return out;
  }
  return value;
}
function safeDecode(s){try{return decodeURIComponent(s)}catch{return s}}

// ---- M3U ----
const attr=(line,name)=>{const m=line.match(new RegExp('\\b'+name+'="([^"]*)"','i'));return m?m[1].trim():''};
export function parseM3U(text,{maxItems=100000}={}){
  const source=String(text||'').replace(/^\uFEFF/,'');
  if(!source.trimStart().startsWith('#EXTM3U'))throw Error('invalid_playlist');
  const lines=source.split(/\r?\n/);const header=lines[0];
  const epgUrl=(attr(header,'url-tvg')||attr(header,'x-tvg-url')).split(',')[0].trim();
  const channels=[];let pending=null,group='';
  for(const raw of lines.slice(1)){
    const line=raw.trim();if(!line)continue;
    if(line.startsWith('#EXTINF')){
      const comma=line.indexOf(',',line.lastIndexOf('"')>0?line.lastIndexOf('"'):0);
      pending={name:(comma>=0?line.slice(comma+1):'').trim().slice(0,512),tvg_id:attr(line,'tvg-id').slice(0,256),tvg_name:attr(line,'tvg-name').slice(0,512),logo:attr(line,'tvg-logo').slice(0,2048),group:attr(line,'group-title').slice(0,256),catchup:attr(line,'catchup')||attr(line,'tvg-rec')?true:false};
      continue;
    }
    if(line.startsWith('#EXTGRP:')){group=line.slice(8).trim().slice(0,256);continue}
    if(line.startsWith('#'))continue;
    if(!pending)pending={name:'',tvg_id:'',tvg_name:'',logo:'',group:'',catchup:false};
    let url;try{url=new URL(line)}catch{pending=null;continue}
    if(!['http:','https:'].includes(url.protocol)){pending=null;continue}
    if(channels.length>=maxItems)throw Error('catalog_too_large');
    channels.push({...pending,group:pending.group||group||'Channels',name:pending.name||pending.tvg_name||'Channel '+(channels.length+1),url:url.href});
    pending=null;
  }
  if(!channels.length)throw Error('invalid_playlist');
  return {epgUrl,channels};
}
// Classify M3U entries the same way Xtream labels them: /movie/ and /series/ paths are VOD.
export function m3uKind(url){const p=new URL(url).pathname;return /\/movie\//.test(p)?'movie':/\/series\//.test(p)?'episode':'live'}

// ---- TV shows from an M3U playlist ----
// Xtream "get.php?username=…&password=…" playlists come from a provider that also has the series API.
export function xtreamFromM3u(link){
  let u;try{u=new URL(link)}catch{return null}
  if(!/\/get\.php$/i.test(u.pathname))return null;
  const username=u.searchParams.get('username')||'',password=u.searchParams.get('password')||'';
  if(!username||!password)return null;
  return {base:u.origin+u.pathname.replace(/\/get\.php$/i,''),username,password};
}
// "Show S01 E02 Title", "Show - S1E2", "Show 1x02". Null when there is no season/episode marker.
export function parseEpisodeName(name){
  const s=String(name||'').trim();
  const m=s.match(/^(.*?)[\s._\-–|:]*\bS(\d{1,3})[\s._-]*E(\d{1,4})\b[\s._\-–|:]*(.*)$/i)||s.match(/^(.*?)[\s._\-–|:]*\b(\d{1,2})x(\d{1,3})\b[\s._\-–|:]*(.*)$/i);
  if(!m)return null;const show=m[1].replace(/[\s._\-–|:]+$/,'').trim();if(!show)return null;
  return {show,season:Number(m[2]),episode:Number(m[3]),title:m[4].trim()};
}
// Group /series/ playlist entries into shows per group-title (the same show in two groups stays two entries,
// like Xtream lists it, so the page can offer both as places to stream from).
export function buildM3uSeries(entries,{maxSeries=20000}={}){
  const cats=new Map(),shows=new Map(),series=[];let nextEp=1;
  for(const e of entries){
    const p=parseEpisodeName(e.name)||{show:String(e.name||'Episode').trim(),season:1,episode:0,title:''};
    const group=e.group||'Series';if(!cats.has(group))cats.set(group,String(cats.size+1));
    const cid=cats.get(group),key=cid+'|'+p.show.toLowerCase();
    let sh=shows.get(key);
    if(!sh){if(series.length>=maxSeries)continue;sh={id:String(series.length+1),name:p.show.slice(0,512),category_id:cid,logo:e.logo||'',episodes:[]};shows.set(key,sh);series.push(sh)}
    if(!sh.logo&&e.logo)sh.logo=e.logo;
    const ext=(new URL(e.url).pathname.match(/\.(mp4|m4v|mov|mkv|avi|webm|ts|m3u8)$/i)||[])[1];
    sh.episodes.push({id:String(nextEp++),season:p.season,episode_num:p.episode,title:(p.title||'').slice(0,512),container_extension:ext?ext.toLowerCase():'mp4',url:e.url,logo:e.logo||''});
  }
  for(const sh of series)sh.episodes.sort((a,b)=>a.season-b.season||a.episode_num-b.episode_num||Number(a.id)-Number(b.id));
  return {categories:[...cats].map(([name,category_id])=>({category_id,category_name:String(name).slice(0,512)})),series};
}

// ---- EPG ----
const b64=s=>{try{const t=Buffer.from(String(s||''),'base64').toString('utf8');return /\uFFFD/.test(t)?String(s||''):t}catch{return String(s||'')}};
export function decodeShortEpg(json,{limit=8}={}){
  const list=Array.isArray(json?.epg_listings)?json.epg_listings:[];
  return list.slice(0,limit).map(e=>{
    const start=Number(e.start_timestamp)||Math.floor(Date.parse(String(e.start||'').replace(' ','T')+'Z')/1000)||0;
    const end=Number(e.stop_timestamp)||Math.floor(Date.parse(String(e.end||e.stop||'').replace(' ','T')+'Z')/1000)||0;
    return {title:b64(e.title).slice(0,200),description:b64(e.description).slice(0,600),start,end};
  }).filter(e=>e.start&&e.end>e.start);
}
export function xmltvTime(s){
  const m=String(s||'').match(/^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})?\s*([+-]\d{4})?/);if(!m)return 0;
  let t=Date.UTC(+m[1],+m[2]-1,+m[3],+m[4],+m[5],+(m[6]||0))/1000;
  if(m[7]){const sign=m[7][0]==='-'?-1:1;t-=sign*(Number(m[7].slice(1,3))*3600+Number(m[7].slice(3,5))*60)}
  return t;
}
const unxml=s=>String(s||'').replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g,'$1').replace(/&lt;/g,'<').replace(/&gt;/g,'>').replace(/&quot;/g,'"').replace(/&apos;/g,"'").replace(/&#(\d+);/g,(_m,n)=>String.fromCodePoint(Number(n))).replace(/&amp;/g,'&').trim();
export function parseXmltv(text,{channels,from,to,perChannel=12}={}){
  const out=new Map();
  const re=/<programme\b([^>]*)>([\s\S]*?)<\/programme>/g;let m;
  while((m=re.exec(text))){
    const attrs=m[1];const ch=unxml((attrs.match(/channel="([^"]*)"/)||[])[1]);
    if(!ch||channels&&!channels.has(ch))continue;
    const start=xmltvTime((attrs.match(/start="([^"]*)"/)||[])[1]),end=xmltvTime((attrs.match(/stop="([^"]*)"/)||[])[1]);
    if(!start||end<=start||end<from||start>to)continue;
    const list=out.get(ch)||[];if(list.length>=perChannel)continue;
    list.push({title:unxml((m[2].match(/<title[^>]*>([\s\S]*?)<\/title>/)||[])[1]).slice(0,200),description:unxml((m[2].match(/<desc[^>]*>([\s\S]*?)<\/desc>/)||[])[1]).slice(0,600),start,end});
    out.set(ch,list);
  }
  for(const list of out.values())list.sort((a,b)=>a.start-b.start);
  return out;
}

// ---- Host allowlist (on top of checkedTarget's private-address SSRF block) ----
export function parseAllowList(value){return String(value||'').split(',').map(s=>s.trim().toLowerCase()).filter(Boolean)}
export function hostAllowed(url,list){
  if(!list.length)return true;
  const host=new URL(url).hostname.toLowerCase().replace(/^\[|\]$/g,'');
  return list.some(rule=>rule.startsWith('*.')?host.endsWith(rule.slice(1))&&host.length>rule.length-1:host===rule);
}

// ---- ffmpeg arguments: input is always our own loopback opaque relay ----
export function assertRelayInput(input){
  const url=new URL(input);
  if(url.protocol!=='http:'||url.hostname!=='127.0.0.1'||!/^\/media\/[A-Za-z0-9_-]+\/[A-Za-z0-9_-]+$/.test(url.pathname)||url.search||url.hash||url.username||url.password)throw Error('unsafe_target');
  return url.href;
}
// tap='mp3': a second output on pipe:3 with the same audio as MP3 (gateway/tap.mjs fans it out to <audio> elements).
// Only added when the source has audio, otherwise ffmpeg would refuse the empty second output. aresample pads the start
// and fills timestamp gaps with silence, so "samples so far / rate" stays on the fMP4 timeline (gateway/tap.mjs relies on it).
export const TAP_ARGS=['-map','0:a:0','-af','aresample=async=1000:first_pts=0','-c:a','libmp3lame','-b:a','128k','-ac','2','-ar','48000','-write_xing','0','-id3v2_version','0','-flush_packets','1','-f','mp3','pipe:3'];
export function fmp4Arguments(input,{video='copy',start=0,live=true,height=1080,hlsOptions=[],audio='aac',tap=''}={}){
  const src=assertRelayInput(input);
  const seek=!live&&start>0?['-ss',String(Math.floor(start))]:[];
  const v=video==='transcode'
    ?['-c:v','libx264','-preset','veryfast','-tune','zerolatency','-profile:v','high','-level:v','4.1','-pix_fmt','yuv420p','-g','48','-keyint_min','48','-sc_threshold','0','-vf','scale=-2:min('+Math.max(240,Math.min(2160,Number(height)||1080))+'\\,ih)']
    :['-c:v','copy'];
  return ['-nostdin','-v','error','-protocol_whitelist','http,tcp,crypto',...hlsOptions,'-rw_timeout','15000000','-fflags','+genpts+discardcorrupt',...(live?[]:['-re']),...seek,'-i',src,
    '-map','0:v:0','-map','0:a:0?',...v,...(audio==='opus'?['-c:a','libopus','-b:a','128k']:['-c:a','aac','-b:a','160k']),'-ac','2','-ar','48000',
    '-f','mp4','-movflags','frag_keyframe+empty_moov+default_base_moof','-frag_duration','1000000','-muxdelay','0','pipe:1',...(tap==='mp3'?TAP_ARGS:[])];
}
export function tsArguments(input,{hlsOptions=[]}={}){
  const src=assertRelayInput(input);
  return ['-nostdin','-v','error','-protocol_whitelist','http,tcp,crypto',...hlsOptions,'-rw_timeout','15000000','-fflags','+genpts+discardcorrupt','-i',src,'-map','0:v:0','-map','0:a:0?','-c','copy','-f','mpegts','pipe:1'];
}
// Live remux processes: bounded count, killed when the viewer goes away.
// With MAX_TRANSCODES=1 (a Pi 4) the single slot must never be held by a stream nobody watches:
//  * a new request from the same owner (same browser tab, or same session for older pages) replaces its old stream;
//  * responses whose socket already closed are reaped before counting;
//  * a busy slot is waited on briefly (a channel switch races the old stream's close) before answering 429;
//  * a stream that stops draining (viewer gone behind a proxy that keeps the socket open) is killed.
// The 200 header is only sent once ffmpeg produces bytes, so a failed start becomes a JSON error the player can show.
export function transcoderError(code,extra={}){return Object.assign(Error(code),extra)}
export function sanitizeFfmpegError(text){
  const lines=String(text||'').split(/\r?\n/).map(l=>l.trim()).filter(Boolean);
  const last=lines.at(-1)||'';
  return last.replace(/[a-z][a-z0-9+.-]*:\/\/\S+?(?=:?(\s|$))/gi,'<url>').replace(/\/(media|iptv\/stream)\/[A-Za-z0-9_-]+\/[A-Za-z0-9_-]+/g,'/$1/…').slice(0,200);
}
export function createLiveTranscoder({spawn=nodeSpawn,maxJobs=2,waitMs=4000,startMs=20000,stallMs=30000,now=Date.now}={}){
  const jobs=new Set();let reserved=0;const waiters=[];
  const capacity=()=>jobs.size+reserved<maxJobs;
  const notify=()=>{while(waiters.length&&capacity()){reserved++;waiters.shift()()}};
  const finish=job=>{if(!jobs.delete(job))return;try{job.tap?.end?.()}catch{};clearTimeout(job.startTimer);clearInterval(job.stallTimer);try{job.child.kill('SIGKILL')}catch{};notify()};
  const reap=()=>{for(const j of [...jobs])if(j.res.destroyed||j.res.socket?.destroyed)finish(j)};
  const busy=()=>transcoderError('transcoder_busy',{status:429,max:maxJobs,active:jobs.size,retryAfter:2});
  const preempt=owner=>{let n=0;if(owner)for(const j of [...jobs])if(j.owner===owner){j.preempted=true;finish(j);try{j.res.destroy()}catch{};n++}return n};
  const slot=()=>{let open=true;return {release(){if(open){open=false;reserved--;notify()}},take(){if(!open)return false;open=false;reserved--;return true}}};
  return {
    get size(){return jobs.size},get max(){return maxJobs},
    stats(){reap();return {max:maxJobs,active:jobs.size,waiting:waiters.length}},
    // Reserve a slot. Replaces the owner's previous stream, then waits up to waitMs for a free slot.
    async acquire(owner,{signal}={}){
      reap();const replaced=preempt(owner);
      if(capacity()){reserved++;return Object.assign(slot(),{replaced})}
      await new Promise((resolve,reject)=>{
        const w=()=>{clearTimeout(t);signal?.removeEventListener?.('abort',ab);resolve()};
        const drop=()=>{const i=waiters.indexOf(w);if(i>=0)waiters.splice(i,1)};
        const ab=()=>{drop();clearTimeout(t);reject(transcoderError('client_gone'))};
        const t=setTimeout(()=>{drop();signal?.removeEventListener?.('abort',ab);reap();if(capacity()){reserved++;resolve()}else reject(busy())},waitMs);
        signal?.addEventListener?.('abort',ab);waiters.push(w);
      });
      return Object.assign(slot(),{replaced,waited:true});
    },
    start(args,res,contentType,{owner='',headers={},slot:held=null,tap=null}={}){
      if(!(held&&held.take())){reap();if(!capacity())throw busy()}
      const child=spawn('ffmpeg',args,{stdio:tap?['ignore','pipe','pipe','pipe']:['ignore','pipe','pipe']});
      const job={child,res,owner,stderr:'',lastDrain:now(),first:true};jobs.add(job);
      // Audio tap (pipe:3): handed to the tap registry, which always drains it. Same process, same slot.
      if(tap&&child.stdio?.[3]){try{job.tap=tap(child.stdio[3])}catch{}}
      child.stderr?.on('data',d=>{job.stderr=(job.stderr+d).slice(-4000)});
      const fail=(status,code)=>{
        if(!res.headersSent&&!res.destroyed){const detail=sanitizeFfmpegError(job.stderr);res.writeHead(status,{'Content-Type':'application/json','Cache-Control':'no-store',...headers});res.end(JSON.stringify({error:code,...(detail?{detail}:{})}))}
        else try{res.destroy()}catch{}
        finish(job);
      };
      child.on('error',()=>fail(502,'transcoder_unavailable'));
      child.stdout.on('data',chunk=>{
        if(job.first){job.first=false;clearTimeout(job.startTimer);if(res.destroyed)return finish(job);res.writeHead(200,{'Content-Type':contentType,'Cache-Control':'no-store','X-Accel-Buffering':'no',...headers})}
        if(!res.write(chunk)){child.stdout.pause();res.once('drain',()=>{job.lastDrain=now();child.stdout.resume()})}else job.lastDrain=now();
      });
      child.on('exit',()=>{if(job.first&&!job.preempted)fail(502,'transcoder_failed');else{if(!res.writableEnded)try{res.end()}catch{};finish(job)}});
      job.startTimer=setTimeout(()=>{if(job.first)fail(504,'transcoder_no_output')},startMs);
      job.stallTimer=setInterval(()=>{if(!job.first&&res.writableNeedDrain&&now()-job.lastDrain>stallMs){try{res.destroy()}catch{};finish(job)}},Math.min(5000,stallMs));
      job.stallTimer.unref?.();job.startTimer.unref?.();
      res.on('close',()=>finish(job));
      return child;
    },
    close(){for(const job of [...jobs])finish(job);jobs.clear()}
  };
}

// ---- TMDB trending (key stays on the Pi) ----
export function trendingTitles(json){
  return (Array.isArray(json?.results)?json.results:[]).slice(0,20).map(r=>({title:String(r.title||r.name||'').trim().slice(0,200),year:String(r.release_date||r.first_air_date||'').slice(0,4),poster:/^\/[A-Za-z0-9_-]+\.(jpg|png)$/.test(r.poster_path||'')?'https://image.tmdb.org/t/p/w342'+r.poster_path:'',backdrop:/^\/[A-Za-z0-9_-]+\.(jpg|png)$/.test(r.backdrop_path||'')?'https://image.tmdb.org/t/p/w780'+r.backdrop_path:'',overview:String(r.overview||'').slice(0,400)})).filter(r=>r.title);
}
export const ticket=()=>randomBytes(24).toString('base64url');
