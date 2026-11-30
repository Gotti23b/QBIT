const ALLOWED_WEB_ORIGINS = new Set(["https://qbit.uno","https://www.qbit.uno","https://gotti23b.github.io"]);
function json(data,status=200){return new Response(JSON.stringify(data),{status,headers:{"content-type":"application/json; charset=utf-8","cache-control":"no-store"}});}
export default {async fetch(request,env){
 const url=new URL(request.url);
 if(url.pathname==="/health")return json({service:"QBIT AI Relay",status:"ok",version:1});
 if(url.pathname!=="/ws"||request.headers.get("Upgrade")?.toLowerCase()!=="websocket")return json({error:"Not found"},404);
 const room=url.searchParams.get("room")||"",token=url.searchParams.get("token")||"",role=url.searchParams.get("role")||"";
 if(!/^[0-9a-f-]{36}$/i.test(room)||!/^[0-9a-f]{64}$/i.test(token)||!["web","extension"].includes(role))return json({error:"Invalid relay credentials"},400);
 const origin=request.headers.get("Origin")||"";
 if(role==="web"&&!ALLOWED_WEB_ORIGINS.has(origin))return json({error:"Origin not allowed"},403);
 if(role==="extension"&&origin&&!origin.startsWith("chrome-extension://")&&!origin.startsWith("moz-extension://"))return json({error:"Extension origin required"},403);
 return env.QBIT_RELAY.get(env.QBIT_RELAY.idFromName(room)).fetch(request);
}};
export class QbitRelayRoom{
 constructor(state){this.state=state;}
 async fetch(request){
  const url=new URL(request.url),token=url.searchParams.get("token")||"",role=url.searchParams.get("role")||"";
  const saved=await this.state.storage.get("token");
  if(saved&&saved!==token)return new Response("Unauthorized",{status:403});
  if(!saved)await this.state.storage.put("token",token);
  await this.state.storage.setAlarm(Date.now()+300000);
  const pair=new WebSocketPair(),client=pair[0],server=pair[1];
  for(const old of this.state.getWebSockets(role)){try{old.close(4001,"Replaced by a newer connection");}catch{}}
  this.state.acceptWebSocket(server,[role]);
  const web=this.state.getWebSockets("web"),ext=this.state.getWebSockets("extension");
  if(web.length&&ext.length){this.send(web[web.length-1],{type:"ready"});this.send(ext[ext.length-1],{type:"ready"});}
  return new Response(null,{status:101,webSocket:client});
 }
 send(socket,payload){try{socket.send(JSON.stringify(payload));}catch{}}
 peer(role){return this.state.getWebSockets(role).at(-1)||null;}
 webSocketMessage(socket,raw){
  let m;try{m=JSON.parse(typeof raw==="string"?raw:raw.toString());}catch{this.send(socket,{type:"error",error:"Invalid JSON message"});return;}
  const role=this.state.getTags(socket)[0];
  if(m.type==="ping"){this.send(socket,{type:"pong"});return;}
  if(m.type==="request"){
   if(role!=="web"){this.send(socket,{type:"error",error:"Only QBIT Web can send AI requests"});return;}
   const id=String(m.id||""),prompt=String(m.message||"");
   if(!/^[a-zA-Z0-9_-]{1,100}$/.test(id)||!prompt.trim()||prompt.length>16000){this.send(socket,{type:"error",error:"Invalid request payload"});return;}
   const ext=this.peer("extension");if(!ext){this.send(socket,{type:"error",error:"QBIT Extension is not connected"});return;}
   this.send(ext,{type:"request",id,provider:String(m.provider||"auto"),message:prompt});return;
  }
  if(m.type==="response"){
   if(role!=="extension"){this.send(socket,{type:"error",error:"Only QBIT Extension can return AI responses"});return;}
   const id=String(m.id||"");if(!/^[a-zA-Z0-9_-]{1,100}$/.test(id))return;
   const web=this.peer("web");if(!web)return;
   this.send(web,{type:"response",id,ok:!!m.ok,answer:String(m.answer||"").slice(0,240000),provider:String(m.provider||"").slice(0,80),error:String(m.error||"").slice(0,1000)});return;
  }
  this.send(socket,{type:"error",error:"Unsupported relay message"});
 }
 webSocketClose(socket,code,reason){const role=this.state.getTags(socket)[0],peer=this.peer(role==="web"?"extension":"web");if(peer)this.send(peer,{type:"peer_closed",code,reason:String(reason||"").slice(0,160)});}
 webSocketError(socket){try{socket.close(1011,"Relay socket error");}catch{}}
 async alarm(){for(const s of this.state.getWebSockets()){try{s.close(4000,"Relay session expired");}catch{}}await this.state.storage.delete("token");}
}