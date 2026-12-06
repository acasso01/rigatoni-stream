import assert from 'node:assert/strict';
import {Readable} from 'node:stream';
import {createGateway,searchKey} from '../gateway/server.mjs';

assert.equal(searchKey('Spider-Man: No Way Home (2021)'),'spidermannowayhome2021');
assert.equal(searchKey('spider man'),'spiderman');
assert.equal(searchKey('Pokémon'),'pokemon');
assert.equal(searchKey('مسلسل'),'مسلسل');

const fake=body=>({response:Object.assign(Readable.from([Buffer.from(body)]),{statusCode:200,headers:{}})});
const calls=[];
const movies=[{stream_id:1,name:'Spider-Man (2002)',category_id:'10',container_extension:'mkv',stream_icon:'http://img.example/s.jpg'},{stream_id:2,name:'The Amazing Spider Man',category_id:'20',container_extension:'mp4'},{stream_id:3,name:'Dune',category_id:'10'},
  ...Array.from({length:400},(_,i)=>({stream_id:1000+i,name:'Batman '+i,category_id:'30'}))];
const shows=[{series_id:7,name:'Spider-Man: The Animated Series',category_id:'40',cover:''},{series_id:8,name:'Severance',category_id:'41',cover:''}];
const upstream=async input=>{const url=new URL(input);
  if(url.pathname==='/player_api.php'){const a=url.searchParams.get('action');calls.push(a+(url.searchParams.has('category_id')?':'+url.searchParams.get('category_id'):''));
    if(a==='get_live_categories')return{url,...fake('[{"category_id":"1","category_name":"US"}]')};
    if(a==='get_live_streams')return{url,...fake('[{"stream_id":5,"name":"US| CNN","category_id":"1"}]')};
    if(a==='get_vod_streams')return{url,...fake(JSON.stringify(movies))};
    if(a==='get_series')return{url,...fake(JSON.stringify(shows))};}
  return{url,...fake('[]')}};
const vault=async u=>String(u).includes('/auth/v1/user')?new Response('{"id":"x"}'):new Response(JSON.stringify({saved:true,server_url:'http://provider.example',username:'dummy-user',password:'dummy-pass'}));
const gw=createGateway({supabaseUrl:'https://v.invalid',publicKey:'k',fetchVault:vault,upstream});
await new Promise(r=>gw.listen(0,'127.0.0.1',r));const root='http://127.0.0.1:'+gw.address().port;
try{
  assert.ok((await (await fetch(root+'/health')).json()).features.includes('catalog_search'));
  const c=await (await fetch(root+'/api/connect',{method:'POST',headers:{Authorization:'Bearer t'}})).json();
  let r=await fetch(root+c.movies_path+'?search='+encodeURIComponent('spider man'));assert.equal(r.status,200);const text=await r.text();
  assert.ok(!text.includes('dummy-pass')&&!text.includes('provider.example'));
  const m=JSON.parse(text);assert.equal(m.search,true);assert.deepEqual(m.movies.map(x=>[x.name,x.category_id]),[['Spider-Man (2002)','10'],['The Amazing Spider Man','20']],'all categories, punctuation ignored');
  assert.match(m.streams['1'],/^\/media\//);assert.match(m.streams['2'],/^\/media\//);assert.match(m.movies[0].stream_icon,/^\/media\//);assert.equal(m.movies[0].poster,undefined);
  assert.deepEqual(calls.filter(x=>x.startsWith('get_vod_streams')),['get_vod_streams'],'full list without category_id');
  r=await fetch(root+c.movies_path+'?search=Spider-Man');assert.equal((await r.json()).total,2);
  assert.equal(calls.filter(x=>x.startsWith('get_vod_streams')).length,1,'index reused for the next keystroke');
  r=await fetch(root+c.movies_path+'?search=batman');const b=await r.json();assert.equal(b.movies.length,300);assert.equal(b.total,400);assert.equal(b.truncated,true);
  r=await fetch(root+c.movies_path+'?search=x');assert.equal(r.status,400);assert.equal((await r.json()).error,'invalid_search');
  // playing a search result works through the movie relay key
  const ticket=m.streams['1'];r=await fetch(root+ticket.replace('/media/','/iptv/stream/')+'?mode=relay',{redirect:'manual'});assert.equal(r.status,307);
  r=await fetch(root+c.series_path+'?search=spiderman');const s=await r.json();assert.deepEqual(s.series.map(x=>[x.kind,x.name,x.stream_id]),[['series','Spider-Man: The Animated Series','7']]);
  assert.deepEqual(calls.filter(x=>x.startsWith('get_series')),['get_series']);
  console.log('PASS catalog search: movies and series across every category, punctuation-insensitive, cached index, capped results, playable streams');
}finally{gw.close();gw.closeAllConnections?.()}
