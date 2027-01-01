import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createPandaSeries } from '../src/modules/catalog/lib/pandaSeries.ts';

const item={id:'secret-series',sourceId:'enabled',sourceItemId:'provider-private',categoryId:'public',title:'Serie Azul',posterUrl:'private-art',type:'series'};
const eps=[{id:'private-9',season:2,episode:3,title:'Retorno'},{id:'private-0',season:1,episode:1,title:'Inicio'},...Array.from({length:9},(_,i)=>({id:'private-'+(10+i),season:1,episode:2+i,title:'Capitulo '+i}))];
function setup(history){
 const replies=[], plays=[];let time=0,safe=true,valid=true;
 const session=createPandaSeries({items:[item,{...item,id:'hidden',categoryId:'hidden'},{...item,id:'disabled',sourceId:'other'}],sources:new Set(['enabled']),categories:new Map([['public','Public'],['hidden','Hidden']]),hidden:new Set(['hidden'])},async(_,reply)=>{replies.push(reply);return true;},async()=>({episodes:eps,history:()=>history,valid:()=>valid,play:async(e,seconds,requestId,current)=>{assert.ok(current());plays.push({e,seconds});replies.push({status:'accepted'});return true;}}),()=>safe,()=>time);
 async function ask(request){await session.receive({requestId:'f'.repeat(32),request});return replies.at(-1);}
 async function root(){const r=await ask({op:'searchseries',query:'série azul'});assert.equal(r.items.length,1);assert.equal(r.items[0].title,item.title);assert.ok(!JSON.stringify(r).includes('private'));return ask({op:'seriesmenu',id:r.items[0].id});}
 return {ask,root,plays,replies,expire:()=>time+=90001,disable:()=>valid=false,block:()=>safe=false,setHistory:h=>history=h};
}
test('unwatched starts at first numbered episode, search is read only',async()=>{
 const f=setup();const r=await f.root();assert.match(r.items[0].title,/in.cio - T1 E1/);assert.equal(f.plays.length,0);
 assert.equal((await f.ask({op:'seriesplay',id:r.items[0].id})).status,'accepted');assert.equal(f.plays[0].e.id,'private-0');assert.equal(f.plays[0].seconds,0);
 assert.equal((await f.ask({op:'seriesplay',id:r.items[0].id})).status,'unavailable');assert.equal(f.plays.length,1);
});
test('resume uses exact native history and fresh current time',async()=>{
 const f=setup({id:'private-9',season:2,episode:3,seconds:42});const r=await f.root();assert.match(r.items[0].title,/Continuar assistindo - T2 E3/);f.setHistory({id:'private-9',season:2,episode:3,seconds:58});await f.ask({op:'seriesplay',id:r.items[0].id});assert.equal(f.plays[0].seconds,58);
});
test('resume relinks exact season/episode after provider renumbering but rejects changed episode',async()=>{
 const f=setup({id:'old',season:2,episode:3,seconds:23});const r=await f.root();assert.match(r.items[0].title,/T2 E3/);f.setHistory({id:'private-0',season:1,episode:1,seconds:99});assert.equal((await f.ask({op:'seriesplay',id:r.items[0].id})).status,'unavailable');assert.equal(f.plays.length,0);
});
test('episode selection pages without changing playback and starts selected episode from zero',async()=>{
 const f=setup({id:'private-9',season:2,episode:3,seconds:42});const r=await f.root();let menu=await f.ask({op:'seriesmenu',id:r.items[1].id});assert.equal(menu.items[0].title,'Temporada 1');menu=await f.ask({op:'seriesmenu',id:menu.items[0].id});assert.equal(menu.items.length,5);menu=await f.ask({op:'seriesmenu',id:menu.items.at(-1).id});assert.equal(f.plays.length,0);assert.match(menu.items[0].title,/T1 E4/);await f.ask({op:'seriesplay',id:menu.items[0].id});assert.equal(f.plays[0].e.episode,4);assert.equal(f.plays[0].seconds,0);
});
test('stale, source removed, wrong action, blocked route fail closed',async()=>{
 for(const condition of ['expire','disable','block']){const f=setup();const r=await f.root();f[condition]();assert.equal((await f.ask({op:'seriesplay',id:r.items[0].id})).status,'unavailable');assert.equal(f.plays.length,0);}
 const f=setup();const r=await f.root();assert.equal((await f.ask({op:'seriesplay',id:r.items[1].id})).status,'unavailable');assert.equal(f.plays.length,0);
});
