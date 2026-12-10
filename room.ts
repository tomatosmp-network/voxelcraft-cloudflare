export class WorldRoom {
 state: DurableObjectState;
 constructor(state:DurableObjectState){this.state=state;}
 async fetch(req:Request):Promise<Response>{
  if(req.headers.get('Upgrade')!=='websocket')return new Response('Expected WebSocket',{status:426});
  const pair=new WebSocketPair(), client=pair[0], server=pair[1];server.accept();
  const url=new URL(req.url), userId=url.searchParams.get('userId')||crypto.randomUUID(), username=url.searchParams.get('username')||'Player';
  const peers=await this.state.storage.get<Record<string,{username:string,x:number,y:number,z:number,yaw:number,pitch:number}>>('peers')||{};
  const mods=await this.state.storage.get<Array<[number,number,number,string|null]>>('mods')||[];
  const players=Object.entries(peers).filter(([id])=>id!==userId).map(([id,p])=>({id,username:p.username,...p}));
  server.send(JSON.stringify({type:'welcome',players,mods}));
  const sendAll=(data:unknown,except?:WebSocket)=>{for(const ws of this.state.getWebSockets())if(ws!==except)try{ws.send(JSON.stringify(data))}catch{}};
  const meta={username,x:0,y:18,z:0,yaw:0,pitch:0};peers[userId]=meta;await this.state.storage.put('peers',peers);
  sendAll({type:'join',player:{id:userId,...meta}},server);
  server.addEventListener('message',async ev=>{try{const m=JSON.parse(String(ev.data));if(!m||typeof m.type!=='string')return;
   if(m.type==='move'){const p=await this.state.storage.get<Record<string,any>>('peers')||{};const old=p[userId]||meta;const x=Number(m.x),y=Number(m.y),z=Number(m.z);if(![x,y,z].every(Number.isFinite))return;p[userId]={...old,x:Math.max(-100000,Math.min(100000,x)),y:Math.max(-64,Math.min(320,y)),z:Math.max(-100000,Math.min(100000,z)),yaw:Number(m.yaw)||0,pitch:Number(m.pitch)||0};await this.state.storage.put('peers',p);sendAll({type:'move',id:userId,...p[userId]},server);}
   else if(m.type==='block'){const a=Number(m.x),b=Number(m.y),c=Number(m.z),block=m.block??m.id??null;if(![a,b,c].every(Number.isInteger))return;const all=await this.state.storage.get<Array<[number,number,number,string|null]>>('mods')||[];const idx=all.findIndex(v=>v[0]===a&&v[1]===b&&v[2]===c);if(idx>=0)all.splice(idx,1);if(block!==null)all.push([a,b,c,String(block).slice(0,64)]);await this.state.storage.put('mods',all);sendAll({type:'block',x:a,y:b,z:c,blockId:block},server);}
   else if(m.type==='inventory'){const p=await this.state.storage.get<Record<string,any>>('peers')||{};if(p[userId]){p[userId]={...p[userId],health:Number.isFinite(m.health)?Math.max(0,Math.min(20,Math.round(m.health))):20,hunger:Number.isFinite(m.hunger)?Math.max(0,Math.min(20,Math.round(m.hunger))):20,inventory:m.inventory||{},hotbar:Array.isArray(m.hotbar)?m.hotbar.slice(0,12):[]};await this.state.storage.put('peers',p);}}
   else if(m.type==='chat'){const text=String(m.text??'').slice(0,200);if(text)sendAll({type:'chat',id:userId,username,text});}
  }catch{try{server.send(JSON.stringify({type:'error',error:'Malformed message'}))}catch{}}});
  server.addEventListener('close',async()=>{const p=await this.state.storage.get<Record<string,any>>('peers')||{};delete p[userId];await this.state.storage.put('peers',p);sendAll({type:'leave',id:userId});});
  return new Response(null,{status:101,webSocket:client});
 }
}
