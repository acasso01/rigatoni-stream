import assert from 'node:assert/strict';
import {Readable} from 'node:stream';
import {createGateway} from '../gateway/server.mjs';
import {parseEpisodeName,buildM3uSeries,xtreamFromM3u} from '../gateway/iptv.mjs';

// ---- pure helpers ----
assert.deepEqual(parseEpisodeName('Severance S01 E02 Half Loop'),{show:'Severance',season:1,episode:2,title:'Half Loop'});
assert.deepEqual(parseEpisodeName('US| The Bear - S2E10'),{show:'US| The Bear',season:2,episode:10,title:''});
assert.deepEqual(parseEpisodeName('Shogun 1x05 Broken to the Fist'),{show:'Shogun',season:1,episode:5,title:'Broken to the Fist'});
assert.equal(parseEpisodeName('Dune (2021)'),null);
assert.deepEqual(xtreamFromM3u('http://p.example:8080/get.php?username=u1&password=p1&type=m3u_plus'),{base:'http://p.example:8080',username:'u1',password:'p1'});
assert.equal(xtreamFromM3u('http://p.example/playlist.m3u?username=u&password=p'),null);
assert.equal(xtreamFromM3u('http://p.example/get.php?username=u'),null);
const built=buildM3uSeries([
  {name:'Severance S01 E02 Half Loop',group:'US| Drama',url:'http://p/series/u/p/2.mkv',logo:''},
  {name:'Severance S01 E01 Good News',group:'US| Drama',url:'http://p/series/u/p/1.mp4',logo:'http://img/s.jpg'},
  {name:'Severance S01 E01 Good News',group:'US| Drama',url:'http://q/series/u/p/1.mp4',logo:''},
  {name:'Severance S01 E01',group:'UK| Series',url:'http://p/series/u/p/9.mp4',logo:''},
  {name:'Mystery Clip',group:'',url:'http://p/series/u/p/5.ts',logo:''}]);
assert.deepEqual(built.categories.map(c=>c.category_name),['US| Drama','UK| Series','Series']);
assert.deepEqual(built.series.map(s=>[s.name,s.category_id,s.episodes.length]),[['Severance','1',3],['Severance','2',1],['Mystery Clip','3',1]]);
assert.deepEqual(built.series[0].episodes.map(e=>[e.season,e.episode_num,e.container_extension]),[[1,1,'mp4'],[1,1,'mp4'],[1,2,'mkv']],'sorted, duplicates kept as extra sources');
assert.equal(built.series[0].logo,'http://img/s.jpg');
console.log('PASS series helpers: episode names, Xtream get.php detection, playlist show catalog');

// ---- gateway: M3U sessions get TV shows ----
const fake=(body,headers={},statusCode=200)=>({response:Object.assign(Readable.from([Buffer.from(body)]),{statusCode,headers})});
const playlist='#EXTM3U\n#EXTINF:-1 group-title="News",US| NEWS\nhttp://provider.example/live/uu/pp/11.m3u8\n'+
 '#EXTINF:-1 group-title="Movies",Film\nhttp://provider.example/movie/uu/pp/12.mp4\n'+
 '#EXTINF:-1 tvg-logo="http://img.example/sev.jpg" group-title="US| Drama",Severance S01 E01 Good News\nhttp://provider.example/series/uu/pp/101.mp4\n'+
 '#EXTINF:-1 group-title="US| Drama",Severance S01 E01 Good News\nhttp://provider.example/series/uu/pp/151.mkv\n'+
 '#EXTINF:-1 group-title="US| Drama",Severance S01 E02\nhttp://provider.example/series/uu/pp/102.mp4\n'+
 '#EXTINF:-1 group-title="UK| Series",Slow Horses S01 E01\nhttp://provider.example/series/uu/pp/201.mp4\n';
let auth1=true;const seen=[];
const upstream=async input=>{
  const url=new URL(input);seen.push(url.pathname+url.search);
  if(url.pathname==='/playlist.m3u'||url.pathname==='/get.php')return{url,...fake(playlist)};
  if(url.pathname==='/player_api.php'){
    const a=url.searchParams.get('action');
    if(!a)return{url,...fake(JSON.stringify({user_info:{auth:auth1?1:0,username:'uu',password:'pp'}}))};
    if(a==='get_series_categories')return{url,...fake(JSON.stringify([{category_id:'7',category_name:'XT| Shows'}]))};
    if(a==='get_series')return{url,...fake(JSON.stringify([{series_id:70,name:'Provider Show',category_id:'7',cover:''}]))};
    if(a==='get_series_info')return{url,...fake(JSON.stringify({info:{name:'Provider Show'},seasons:[],episodes:{'1':[{id:'7001',episode_num:1,title:'Pilot',container_extension:'mp4'}]}}))};
  }
  if(/\/series\//.test(url.pathname))return{url,...fake('episode-bytes',{'content-type':'video/mp4','content-length':'13'})};
  return{url,...fake('not found',{},404)};
};
const vault=async(url,{headers})=>headers.Authorization!=='Bearer dummy-auth'?new Response('{}',{status:401}):new Response(JSON.stringify({id:'user-1'}),{status:200});
const gateway=createGateway({supabaseUrl:'https://vault.example.invalid',publicKey:'k',fetchVault:vault,upstream,allowedHosts:'provider.example,img.example'});
await new Promise(r=>gateway.listen(0,'127.0.0.1',r));
const root='http://127.0.0.1:'+gateway.address().port,auth={Authorization:'Bearer dummy-auth'};
const connect=async link=>{const r=await fetch(root+'/iptv/m3u',{method:'POST',headers:auth,body:JSON.stringify({url:link})});assert.equal(r.status,200);const text=await r.text();assert.ok(!text.includes('uu/pp')&&!text.includes('password=')&&!text.includes('provider.example'),'provider login never returned');return JSON.parse(text)};
try{
  assert.ok((await (await fetch(root+'/health')).json()).features.includes('m3u_series'));
  // Plain playlist: shows come from its own /series/ entries.
  let m=await connect('http://provider.example/playlist.m3u');
  assert.equal(m.channels.length,1,'live TV unchanged');assert.equal(m.vod_skipped,1,'only the movie is skipped');
  assert.equal(m.series_path,'/api/series/'+m.iptv_session);
  let r=await fetch(root+m.series_path);let cat=await r.json();
  assert.deepEqual(cat.categories.map(c=>c.category_name),['US| Drama','UK| Series']);
  assert.deepEqual(cat.series.map(s=>[s.kind,s.name,s.category_id]),[['series','Severance','1'],['series','Slow Horses','2']]);
  assert.match(cat.series[0].stream_icon,/^\/media\//);
  r=await fetch(root+m.series_path+'?category_id=2');cat=await r.json();assert.equal(cat.browse_by_category,true);assert.deepEqual(cat.series.map(s=>s.name),['Slow Horses']);
  assert.equal((await fetch(root+m.series_path+'?category_id=99')).status,400);
  r=await fetch(root+m.series_path+'/info?series_id=1');const info=await r.json();
  assert.equal(info.info.name,'Severance');assert.deepEqual(info.seasons.map(s=>s.season_number),[1]);
  assert.deepEqual(info.episodes['1'].map(e=>[e.episode_num,e.container_extension]),[[1,'mp4'],[1,'mkv'],[2,'mp4']],'both sources of E1 listed');
  for(const ep of info.episodes['1'])assert.match(info.streams[ep.id],/^\/media\/[A-Za-z0-9_-]+\/[A-Za-z0-9_-]+$/);
  assert.ok(!JSON.stringify(info).includes('provider.example'));
  r=await fetch(root+info.streams[info.episodes['1'][0].id]);assert.equal(r.status,200);assert.equal(await r.text(),'episode-bytes');
  assert.equal((await fetch(root+m.series_path+'/info?series_id=9')).status,400);
  assert.equal((await fetch(root+m.series_path+'/info?series_id=x')).status,400);
  // Xtream get.php playlist: the provider's series API is used (posters, seasons, full catalog).
  m=await connect('http://provider.example/get.php?username=uu&password=pp&type=m3u_plus');
  assert.equal(m.channels.length,1);r=await fetch(root+m.series_path);cat=await r.json();assert.deepEqual(cat.categories.map(c=>c.category_name),['XT| Shows']);assert.equal(cat.series[0].name,'Provider Show');
  r=await fetch(root+m.series_path+'/info?series_id=70');const xi=await r.json();assert.equal(xi.episodes['1'][0].title,'Pilot');assert.ok(!JSON.stringify(xi).includes('uu/pp'));
  // get.php whose player API refuses the login falls back to the playlist's entries.
  auth1=false;m=await connect('http://provider.example/get.php?username=uu&password=pp');cat=await (await fetch(root+m.series_path)).json();assert.deepEqual(cat.series.map(s=>s.name),['Severance','Slow Horses']);
  // Live-only playlist: no series_path, and the series route says so.
  const live=createGateway({supabaseUrl:'https://vault.example.invalid',publicKey:'k',fetchVault:vault,upstream:async input=>{const url=new URL(input);return{url,...fake('#EXTM3U\n#EXTINF:-1,A\nhttp://provider.example/live/a/b/1.m3u8\n')}},allowedHosts:'provider.example'});
  await new Promise(res=>live.listen(0,'127.0.0.1',res));
  try{const lr=await fetch('http://127.0.0.1:'+live.address().port+'/iptv/m3u',{method:'POST',headers:auth,body:JSON.stringify({url:'http://provider.example/x.m3u'})});const lm=await lr.json();assert.equal(lm.series_path,undefined);
    assert.equal((await fetch('http://127.0.0.1:'+live.address().port+'/api/series/'+lm.iptv_session)).status,404)}finally{live.close();live.closeAllConnections?.()}
  console.log('PASS series over M3U: playlist shows by category, seasons and duplicate-episode sources, Xtream get.php series API with fallback, live TV unchanged');
}finally{gateway.close();gateway.closeAllConnections?.()}
