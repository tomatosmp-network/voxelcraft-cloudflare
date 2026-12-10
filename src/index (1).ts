export interface Env {
 DB: D1Database;
 WORLD_ROOMS: DurableObjectNamespace;
 SESSION_SECRET: string;
}

const json = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status, headers: { 'content-type':'application/json; charset=utf-8', 'access-control-allow-origin':'*', 'access-control-allow-headers':'content-type,authorization', 'access-control-allow-methods':'GET,POST,PUT,DELETE,OPTIONS' } });
const id = () => crypto.randomUUID();
const b64 = (buf: ArrayBuffer) => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g,'-').replace(/\//g,'_').replace(/=+$/,'');
const unb64 = (s:string) => Uint8Array.from(atob(s.replace(/-/g,'+').replace(/_/g,'/')),c=>c.charCodeAt(0));
async function hmac(secret:string, data:string) { const k=await crypto.subtle.importKey('raw',new TextEncoder().encode(secret),{name:'HMAC',hash:'SHA-256'},false,['sign']); return b64(await crypto.subtle.sign('HMAC',k,new TextEncoder().encode(data))); }
async function token(env:Env, u:any) { const payload=b64(new TextEncoder().encode(JSON.stringify({userId:u.id,username:u.username,isGuest:!!u.is_guest,expiresAt:Date.now()+7*86400000})).buffer); return payload+'.'+await hmac(env.SESSION_SECRET,payload); }
async function auth(req:Request,env:Env) { const t=(req.headers.get('authorization')||'').replace(/^Bearer\s+/i,''); const [p,s]=t.split('.'); if(!p||!s||s!==await hmac(env.SESSION_SECRET,p)) return null; try { const v=JSON.parse(new TextDecoder().decode(unb64(p))); if(v.expiresAt<Date.now()) return null; return await env.DB.prepare('SELECT * FROM users WHERE id=?').bind(v.userId).first<any>(); } catch { return null; } }
async function body(req:Request){try{return await req.json<any>()}catch{return {}}}
function publicUser(u:any){return {id:u.id,playerId:u.id,username:u.username,friendCode:u.friend_code,isGuest:!!u.is_guest,skinId:u.skin_id||'default',coins:u.coins||0};}
async function passwordHash(password:string,salt:string){const km=await crypto.subtle.importKey('raw',new TextEncoder().encode(password),'PBKDF2',false,['deriveBits']);return b64(await crypto.subtle.deriveBits({name:'PBKDF2',salt:new TextEncoder().encode(salt),iterations:120000,hash:'SHA-256'},km,256));}
function code(){return Math.random().toString(36).slice(2,8).toUpperCase();}
// Friend code input: "vc-8a9f12" / " 8A9F12 " -> "8A9F12"
const normCode = (s:unknown) => String(s||'').trim().toUpperCase().replace(/^VC-/,'');
async function acceptRequest(env:Env, reqId:string, fromId:string, toId:string){
 await env.DB.batch([
  env.DB.prepare("UPDATE vc_friend_requests SET status='accepted' WHERE id=?").bind(reqId),
  env.DB.prepare('INSERT OR IGNORE INTO vc_friends(user_id,friend_id,created_at) VALUES(?,?,?)').bind(toId,fromId,Date.now()),
  env.DB.prepare('INSERT OR IGNORE INTO vc_friends(user_id,friend_id,created_at) VALUES(?,?,?)').bind(fromId,toId,Date.now())
 ]);
}

export default { async fetch(req:Request,env:Env):Promise<Response>{
 if(req.method==='OPTIONS') return json({ok:true});
 const url=new URL(req.url), p=url.pathname;
 try {
  if(p==='/api/health') return json({ok:true,service:'VoxelCraft Cloudflare Backend',status:'online',platform:'Cloudflare Workers + Durable Objects',timestamp:Date.now()});
  if(p==='/api/auth/guest'&&req.method==='POST'){const b=await body(req);const username=String(b.username||'Player').trim().slice(0,20)||'Player';const u={id:id(),username:username+'_'+code().slice(0,3),friend_code:code(),is_guest:1,skin_id:String(b.skinId||'default').slice(0,40),coins:0};await env.DB.prepare('INSERT INTO users(id,username,friend_code,is_guest,skin_id,coins,created_at) VALUES(?,?,?,?,?,?,?)').bind(u.id,u.username,u.friend_code,1,u.skin_id,0,Date.now()).run();return json({token:await token(env,u),user:publicUser(u),player:publicUser(u),isGuest:true},201);}
  if((p==='/api/auth/register'||p==='/api/auth/login')&&req.method==='POST'){const b=await body(req), username=String(b.username||'').trim(), password=String(b.password||'');if(username.length<3||username.length>20||password.length<8)return json({error:'Username must be 3-20 characters and password at least 8 characters'},400);let u:any;if(p.endsWith('register')){const salt=crypto.randomUUID(), hash=await passwordHash(password,salt);u={id:id(),username,friend_code:code(),is_guest:0,skin_id:String(b.skinId||'default'),coins:0};try{await env.DB.prepare('INSERT INTO users(id,username,friend_code,password_salt,password_hash,is_guest,skin_id,coins,created_at) VALUES(?,?,?,?,?,?,?,?,?)').bind(u.id,u.username,u.friend_code,salt,hash,0,u.skin_id,0,Date.now()).run()}catch{return json({error:'Username already taken'},409)}}else{u=await env.DB.prepare('SELECT * FROM users WHERE username=? COLLATE NOCASE').bind(username).first<any>();if(!u||!u.password_salt||await passwordHash(password,u.password_salt)!==u.password_hash)return json({error:'Invalid username or password'},401)}return json({token:await token(env,u),user:publicUser(u),player:publicUser(u)},p.endsWith('register')?201:200);}
  const user=await auth(req,env);

  // ---------- AUTH: logout + profile ----------
  if(p==='/api/auth/logout'&&req.method==='POST')return json({ok:true});
  if(p==='/api/auth/profile'&&req.method==='GET'){if(!user)return json({error:'Authentication required'},401);return json({user:publicUser(user)});}
  if(p==='/api/auth/profile'&&req.method==='PUT'){
   if(!user)return json({error:'Authentication required'},401);
   const b=await body(req);
   const skinId=String(b.skinId||user.skin_id||'default').slice(0,40);
   const coins=Number.isFinite(Number(b.coins))?Math.max(0,Math.min(1000000000,Math.floor(Number(b.coins)))):(user.coins||0);
   await env.DB.prepare('UPDATE users SET skin_id=?,coins=? WHERE id=?').bind(skinId,coins,user.id).run();
   return json({ok:true,user:publicUser({...user,skin_id:skinId,coins})});
  }

  // ---------- FRIENDS ----------
  if(p==='/api/friends'&&req.method==='GET'){
   if(!user)return json({error:'Authentication required'},401);
   const fr=await env.DB.prepare('SELECT u.id,u.username,u.friend_code FROM vc_friends f JOIN users u ON u.id=f.friend_id WHERE f.user_id=? ORDER BY u.username').bind(user.id).all<any>();
   const rq=await env.DB.prepare("SELECT r.id,u.username,u.friend_code FROM vc_friend_requests r JOIN users u ON u.id=r.from_id WHERE r.to_id=? AND r.status='pending' ORDER BY r.created_at DESC").bind(user.id).all<any>();
   return json({friendCode:user.friend_code,friends:fr.results.map((f:any)=>({id:f.id,username:f.username,friendCode:f.friend_code,online:false,worldId:null,worldName:null})),incomingRequests:rq.results});
  }
  if(p==='/api/friends/request'&&req.method==='POST'){
   if(!user)return json({error:'Authentication required'},401);
   const b=await body(req);
   const target=await env.DB.prepare('SELECT id,username FROM users WHERE friend_code=?').bind(normCode(b.friendCode)).first<any>();
   if(!target)return json({error:'No player found with that Friend Code'},404);
   if(target.id===user.id)return json({error:"You can't add yourself"},400);
   const already=await env.DB.prepare('SELECT 1 x FROM vc_friends WHERE user_id=? AND friend_id=?').bind(user.id,target.id).first();
   if(already)return json({error:'Already friends'},409);
   const reverse=await env.DB.prepare("SELECT id FROM vc_friend_requests WHERE from_id=? AND to_id=? AND status='pending'").bind(target.id,user.id).first<any>();
   if(reverse){await acceptRequest(env,reverse.id,target.id,user.id);return json({ok:true,accepted:true,target:{username:target.username}});}
   const sent=await env.DB.prepare("SELECT id FROM vc_friend_requests WHERE from_id=? AND to_id=? AND status='pending'").bind(user.id,target.id).first();
   if(sent)return json({error:'Friend request already sent'},409);
   await env.DB.prepare("INSERT INTO vc_friend_requests(id,from_id,to_id,status,created_at) VALUES(?,?,?,'pending',?)").bind(id(),user.id,target.id,Date.now()).run();
   return json({ok:true,target:{username:target.username}},201);
  }
  const rm=p.match(/^\/api\/friends\/requests\/([^/]+)\/respond$/);
  if(rm&&req.method==='POST'){
   if(!user)return json({error:'Authentication required'},401);
   const b=await body(req);
   const r=await env.DB.prepare("SELECT id,from_id FROM vc_friend_requests WHERE id=? AND to_id=? AND status='pending'").bind(rm[1],user.id).first<any>();
   if(!r)return json({error:'Request not found'},404);
   if(b.action==='accept')await acceptRequest(env,r.id,r.from_id,user.id);
   else await env.DB.prepare("UPDATE vc_friend_requests SET status='rejected' WHERE id=?").bind(r.id).run();
   return json({ok:true});
  }
  const fm=p.match(/^\/api\/friends\/([^/]+)$/);
  if(fm&&req.method==='DELETE'){
   if(!user)return json({error:'Authentication required'},401);
   await env.DB.batch([
    env.DB.prepare('DELETE FROM vc_friends WHERE user_id=? AND friend_id=?').bind(user.id,fm[1]),
    env.DB.prepare('DELETE FROM vc_friends WHERE user_id=? AND friend_id=?').bind(fm[1],user.id)
   ]);
   return json({ok:true});
  }

  // ---------- WORLDS ----------
  if(p==='/api/worlds/public'&&req.method==='GET'){const rows=await env.DB.prepare("SELECT w.*,u.username owner_name FROM worlds w JOIN users u ON u.id=w.owner_id WHERE w.visibility='public' ORDER BY w.updated_at DESC LIMIT 100").all<any>();return json({worlds:rows.results.map((w:any)=>({...w,ownerName:w.owner_name,onlinePlayers:0,updatedAt:w.updated_at}))});}
  if(p==='/api/worlds'&&req.method==='GET'){if(!user)return json({error:'Authentication required'},401);const r=await env.DB.prepare('SELECT * FROM worlds WHERE owner_id=? ORDER BY updated_at DESC').bind(user.id).all<any>();return json({worlds:r.results.map((w:any)=>({...w,ownerName:user.username,isOwner:true,onlinePlayers:0,updatedAt:w.updated_at}))});}
  if(p==='/api/worlds'&&req.method==='POST'){if(!user)return json({error:'Authentication required'},401);const b=await body(req), wid=id(), name=String(b.name||'My World').slice(0,40), max=Math.min(32,Math.max(2,Number(b.maxPlayers)||16));await env.DB.prepare('INSERT INTO worlds(id,owner_id,name,description,seed,game_mode,difficulty,preset,visibility,max_players,state_json,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)').bind(wid,user.id,name,String(b.description||'').slice(0,160),String(b.seed||'1337'),String(b.gameMode||'survival'),String(b.difficulty||'normal'),String(b.preset||'default'),b.visibility==='private'?'private':'public',max,'{}',Date.now()).run();return json({world:{id:wid,name,description:b.description||'',ownerId:user.id,ownerName:user.username,isOwner:true,seed:b.seed||'1337',gameMode:b.gameMode||'survival',difficulty:b.difficulty||'normal',preset:b.preset||'default',visibility:b.visibility==='private'?'private':'public',maxPlayers:max,onlinePlayers:0,updatedAt:Date.now()}},201);}
  const wm=p.match(/^\/api\/worlds\/([^/]+)(?:\/(save|invite))?$/);
  if(wm){
   if(!user)return json({error:'Authentication required'},401);
   const wid=wm[1],w=await env.DB.prepare('SELECT * FROM worlds WHERE id=?').bind(wid).first<any>();
   if(!w)return json({error:'World not found'},404);
   if(w.visibility==='private'&&w.owner_id!==user.id){
    const inv=await env.DB.prepare('SELECT 1 x FROM world_invites WHERE world_id=? AND user_id=?').bind(wid,user.id).first();
    if(!inv)return json({error:'Forbidden'},403);
   }
   if(wm[2]==='save'&&req.method==='PUT'){if(w.owner_id!==user.id)return json({error:'Only owner can save'},403);const b=await body(req);const prev=JSON.parse(w.state_json||'{}');const next={...prev,...b,mods:Array.isArray(b.mods)?b.mods:prev.mods||[]};await env.DB.prepare('UPDATE worlds SET state_json=?,updated_at=? WHERE id=?').bind(JSON.stringify(next),Date.now(),wid).run();return json({ok:true});}
   if(wm[2]==='invite'&&req.method==='POST'){
    if(w.owner_id!==user.id)return json({error:'Only owner can invite'},403);
    const b=await body(req);
    const target=await env.DB.prepare('SELECT id,username FROM users WHERE friend_code=?').bind(normCode(b.friendCode)).first<any>();
    if(!target)return json({error:'No player found with that Friend Code'},404);
    if(target.id===user.id)return json({error:"You can't invite yourself"},400);
    await env.DB.prepare('INSERT OR IGNORE INTO world_invites(world_id,user_id,created_at) VALUES(?,?,?)').bind(wid,target.id,Date.now()).run();
    return json({ok:true,invited:{id:target.id,username:target.username}});
   }
   if(!wm[2]&&req.method==='DELETE'){
    if(w.owner_id!==user.id)return json({error:'Only owner can delete'},403);
    await env.DB.batch([
     env.DB.prepare('DELETE FROM world_invites WHERE world_id=?').bind(wid),
     env.DB.prepare('DELETE FROM worlds WHERE id=?').bind(wid)
    ]);
    return json({ok:true});
   }
   if(!wm[2]&&req.method==='GET'){const s=JSON.parse(w.state_json||'{}');return json({world:{id:w.id,name:w.name,infinite:true,seed:w.seed,gameMode:w.game_mode,difficulty:w.difficulty,preset:w.preset,visibility:w.visibility,maxPlayers:w.max_players,isOwner:w.owner_id===user.id,pos:s.pos||{x:0,y:18,z:0},yaw:s.yaw||0,pitch:s.pitch||0,health:s.health??20,hunger:s.hunger??20,inventory:s.inventory||null,hotbar:s.hotbar||null,mods:s.mods||[]}});}
  }
  if(p==='/api/servers'&&req.method==='GET')return json({servers:[],timestamp:Date.now(),note:'Live rooms appear after a player connects.'});

  // ---------- MULTIPLAYER WEBSOCKET ----------
  if(p==='/mp'&&req.headers.get('Upgrade')==='websocket'){
   const wid=url.searchParams.get('worldId')||'';
   const t=url.searchParams.get('token')||'';
   const [a,s]=t.split('.');
   if(!a||s!==await hmac(env.SESSION_SECRET,a))return json({error:'Unauthorized'},401);
   let payload:any;
   try{payload=JSON.parse(new TextDecoder().decode(unb64(a)))}catch{return json({error:'Bad token'},401)}
   if(payload.expiresAt<Date.now())return json({error:'Expired token'},401);
   const w=await env.DB.prepare('SELECT id,owner_id,visibility FROM worlds WHERE id=?').bind(wid).first<any>();
   let allowed=!!w&&(w.visibility!=='private'||w.owner_id===payload.userId);
   if(w&&!allowed){
    const inv=await env.DB.prepare('SELECT 1 x FROM world_invites WHERE world_id=? AND user_id=?').bind(wid,payload.userId).first();
    allowed=!!inv;
   }
   if(!allowed)return json({error:'World unavailable'},404);
   const liveUser=await env.DB.prepare('SELECT id,username FROM users WHERE id=?').bind(payload.userId).first<any>();
   if(!liveUser)return json({error:'Session user not found'},401);
   const roomUrl=new URL(req.url);
   roomUrl.searchParams.set('userId',liveUser.id);
   roomUrl.searchParams.set('username',liveUser.username);
   const stub=env.WORLD_ROOMS.get(env.WORLD_ROOMS.idFromName(wid));
   return stub.fetch(new Request(roomUrl.toString(),req));
  }
  if(p.startsWith('/api/'))return json({error:'Endpoint not implemented in Cloudflare edition yet',path:p},501);
  return json({ok:true,name:'VoxelCraft Cloudflare Backend'});
 }catch(e){return json({error:(e as Error).message||'Internal error'},500)}
 }};

export { WorldRoom } from './room';
