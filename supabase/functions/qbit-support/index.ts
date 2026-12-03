import { createClient } from "npm:@supabase/supabase-js@2";
import nodemailer from "npm:nodemailer@^9";
import { simpleParser } from "npm:mailparser@3.7.4";

const cors = {"Access-Control-Allow-Origin":"*","Access-Control-Allow-Headers":"authorization, apikey, content-type, x-client-info, x-qbit-support-sync-secret","Access-Control-Allow-Methods":"POST, OPTIONS","Content-Type":"application/json"};
const reply = (data: unknown, status=200) => new Response(JSON.stringify(data), {status,headers:cors});
const envJson = (key:string) => { try{return JSON.parse(Deno.env.get(key)||"null");}catch{return null;} };
const url = Deno.env.get("SUPABASE_URL") || "";
const pub = envJson("SUPABASE_PUBLISHABLE_KEYS")?.default || Deno.env.get("SUPABASE_ANON_KEY") || Deno.env.get("SUPABASE_PUBLISHABLE_KEY");
const secret = envJson("SUPABASE_SECRET_KEYS")?.default || Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") || Deno.env.get("SUPABASE_SECRET_KEY");
const admin = url && secret ? createClient(url,secret,{auth:{persistSession:false,autoRefreshToken:false}}) : null;
const clean = (v:unknown,n=12000) => String(v??"").replace(/\u0000/g,"").trim().slice(0,n);
const categories = ["account","login","billing","bug","feature","devices","workspace","other"];
const statuses = ["open","in_progress","waiting_for_user","resolved","closed"];
const priorities = ["low","normal","high","urgent"];

async function getUser(req:Request) {
  const h=req.headers.get("Authorization");
  if(!h?.startsWith("Bearer ")||!pub)return null;
  const c=createClient(url,pub,{auth:{persistSession:false,autoRefreshToken:false}});
  const {data,error}=await c.auth.getUser(h.slice(7));
  return error||!data.user||data.user.is_anonymous?null:data.user;
}
async function staff(id:string) {
  const {data,error}=await admin!.from("support_staff").select("role").eq("user_id",id).eq("active",true).in("role",["owner","operator"]).limit(1);
  if(error)throw new Error("STAFF_CHECK_FAILED");
  return !!data?.length;
}
async function mail(to:string,subject:string,text:string) {
  const host=Deno.env.get("QBIT_SUPPORT_SMTP_HOST"),port=Number(Deno.env.get("QBIT_SUPPORT_SMTP_PORT")||465);
  const user=Deno.env.get("QBIT_SUPPORT_SMTP_USER"),pass=Deno.env.get("QBIT_SUPPORT_SMTP_PASSWORD");
  if(!host||!user||!pass)throw new Error("SUPPORT_SMTP_SECRET_MISSING");
  const transport=nodemailer.createTransport({host,port,secure:port===465,auth:{user,pass},connectionTimeout:12000,greetingTimeout:12000,socketTimeout:20000});
  try{await transport.sendMail({from:Deno.env.get("QBIT_SUPPORT_FROM")||"QBIT Support <support@qbit.uno>",to,subject,text});}
  finally{await transport.close();}
}
async function addMessage(ticketId:string,fields:Record<string,unknown>) {
  const {data,error}=await admin!.from("support_messages").insert({ticket_id:ticketId,...fields}).select("id,sender_type,sender_email,body,is_internal,channel,created_at").single();
  if(error)throw new Error("MESSAGE_SAVE_FAILED");
  await admin!.from("support_tickets").update({updated_at:new Date().toISOString(),last_message_at:new Date().toISOString()}).eq("id",ticketId);
  return data;
}
async function syncInbox() {
  const host=Deno.env.get("QBIT_SUPPORT_IMAP_HOST"),port=Number(Deno.env.get("QBIT_SUPPORT_IMAP_PORT")||993);
  const user=Deno.env.get("QBIT_SUPPORT_IMAP_USER"),pass=Deno.env.get("QBIT_SUPPORT_IMAP_PASSWORD");
  if(!host||!user||!pass)throw new Error("SUPPORT_IMAP_SECRET_MISSING");
  const {data:state}=await admin!.from("support_mailbox_state").select("uid_validity,last_uid").eq("mailbox",user).maybeSingle();
  const conn=await Deno.connectTls({hostname:host,port});
  const reader=conn.readable.getReader(),writer=conn.writable.getWriter();
  const encoder=new TextEncoder(),decoder=new TextDecoder();
  let pending=new Uint8Array(0),tagNumber=0,processed=0,stage="greeting";
  async function fill(size:number) {
    while(pending.length<size) {
      const next=await reader.read();
      if(next.done||!next.value)throw new Error("IMAP_CONNECTION_CLOSED");
      const merged=new Uint8Array(pending.length+next.value.length);
      merged.set(pending);merged.set(next.value,pending.length);pending=merged;
    }
  }
  async function readLine() {
    while(true) {
      for(let i=0;i+1<pending.length;i++) {
        if(pending[i]===13&&pending[i+1]===10) {
          const line=pending.slice(0,i);pending=pending.slice(i+2);return decoder.decode(line);
        }
      }
      const next=await reader.read();
      if(next.done||!next.value)throw new Error("IMAP_CONNECTION_CLOSED");
      const merged=new Uint8Array(pending.length+next.value.length);
      merged.set(pending);merged.set(next.value,pending.length);pending=merged;
    }
  }
  async function readExact(size:number) {
    await fill(size);const data=pending.slice(0,size);pending=pending.slice(size);return data;
  }
  async function command(commandText:string) {
    tagNumber++;
    const tag="QBIT"+String(tagNumber).padStart(4,"0");
    await writer.write(encoder.encode(tag+" "+commandText+"\r\n"));
    const lines:string[]=[],literals:Uint8Array[]=[];
    while(true) {
      const line=await readLine();lines.push(line);
      const literal=line.match(/\{(\d+)\}$/);
      if(literal)literals.push(await readExact(Number(literal[1])));
      if(line.startsWith(tag+" ")) {
        if(!line.toUpperCase().startsWith(tag+" OK"))throw new Error("IMAP_COMMAND_FAILED:"+line);
        return {lines,literals};
      }
    }
  }
  const quote=(value:string)=>'"'+value.replace(/\\/g,"\\\\").replace(/"/g,'\\"')+'"';
  let lastUid=Number(state?.last_uid||0),validity:number|null=null;
  try {
    stage="read-greeting";
    const greeting=await readLine();
    if(!greeting.toUpperCase().startsWith("* OK"))throw new Error("IMAP_BAD_GREETING:"+greeting.slice(0,160));
    stage="login";
    await command("LOGIN "+quote(user)+" "+quote(pass));
    stage="select-inbox";
    const selected=await command("SELECT INBOX");
    for(const line of selected.lines) {
      const match=line.match(/\[UIDVALIDITY\s+(\d+)\]/i);
      if(match)validity=Number(match[1]);
    }
    if(state?.uid_validity&&validity&&Number(state.uid_validity)!==validity)lastUid=0;
    stage="search-uids";
    const search=await command("UID SEARCH UID "+String(lastUid+1)+":*");
    const searchLine=search.lines.find(line=>line.startsWith("* SEARCH"))||"";
    const uids=searchLine.replace("* SEARCH","").trim().split(/\s+/).filter(Boolean).map(Number).filter(n=>Number.isFinite(n)&&n>lastUid);
    for(const uid of uids) {
      stage="fetch-uid-"+uid;
      const fetched=await command("UID FETCH "+uid+" (UID BODY.PEEK[])");
      const raw=fetched.literals[0];
      if(!raw){lastUid=Math.max(lastUid,uid);continue;}
      stage="parse-uid-"+uid;
      const parsed=await simpleParser(raw);
      const from=parsed.from?.value?.[0];
      const sender=clean(from?.address,320).toLowerCase();
      const senderName=clean(from?.name,120)||null;
      const messageId=clean(parsed.messageId,500)||null;
      const subject=clean(parsed.subject,240)||"Consulta por correo";
      if(!sender||sender===user.toLowerCase()){lastUid=Math.max(lastUid,uid);continue;}
      if(messageId) {
        const {data:dup}=await admin!.from("support_messages").select("id").eq("external_message_id",messageId).maybeSingle();
        if(dup){lastUid=Math.max(lastUid,uid);continue;}
      }
      const body=clean(parsed.text||"",12000);
      if(!body){lastUid=Math.max(lastUid,uid);continue;}
      let ticket:any=null;
      const match=subject.match(/\[QBIT-(\d+)\]/i);
      if(match){const {data}=await admin!.from("support_tickets").select("*").eq("ticket_number",Number(match[1])).maybeSingle();ticket=data;}
      if(!ticket&&parsed.inReplyTo) {
        const {data:origin}=await admin!.from("support_messages").select("ticket_id").eq("external_message_id",clean(parsed.inReplyTo,500)).maybeSingle();
        if(origin){const {data}=await admin!.from("support_tickets").select("*").eq("id",origin.ticket_id).maybeSingle();ticket=data;}
      }
      if(ticket) {
        await addMessage(ticket.id,{sender_type:"requester",sender_email:sender,body,channel:"email",external_message_id:messageId,in_reply_to:clean(parsed.inReplyTo,500)||null});
        if(["resolved","closed"].includes(ticket.status))await admin!.from("support_tickets").update({status:"open"}).eq("id",ticket.id);
      } else {
        const {data:created,error}=await admin!.from("support_tickets").insert({requester_email:sender,requester_name:senderName,source:"email",category:"other",subject:subject.replace(/\[QBIT-\d+\]\s*/i,"").slice(0,240)||"Consulta por correo",metadata:{email_message_id:messageId}}).select("*").single();
        if(error)throw new Error("INBOUND_TICKET_CREATE_FAILED");
        await addMessage(created.id,{sender_type:"requester",sender_email:sender,body,channel:"email",external_message_id:messageId});
        try{await mail(sender,"[QBIT-"+created.ticket_number+"] Recibimos tu consulta","Recibimos tu mensaje y creamos el ticket #"+created.ticket_number+". Respondé este correo para agregar información.\n\nQBIT Support");}
        catch(e){console.error("[QBIT Support] Receipt mail failed",e instanceof Error?e.message:"unknown");}
      }
      stage="mark-seen-"+uid;
      await command("UID STORE "+uid+" +FLAGS (\\Seen)");
      lastUid=Math.max(lastUid,uid);processed++;
    }
    stage="save-mailbox-state";
    const {error}=await admin!.from("support_mailbox_state").upsert({mailbox:user,uid_validity:validity,last_uid:lastUid,last_synced_at:new Date().toISOString(),last_error:null,updated_at:new Date().toISOString()},{onConflict:"mailbox"});
    if(error)throw new Error("MAILBOX_STATE_SAVE_FAILED");
    stage="logout";
    try{await command("LOGOUT");}catch{}
  } catch(e) {
    console.error("[QBIT Support] IMAP sync stage failed:",stage,e instanceof Error?e.message:"unknown");
    await admin!.from("support_mailbox_state").upsert({mailbox:user,last_error:stage+": "+(e instanceof Error?e.message:"IMAP_SYNC_FAILED"),updated_at:new Date().toISOString()},{onConflict:"mailbox"});
    throw e;
  } finally {
    try{reader.releaseLock();}catch{}
    try{writer.releaseLock();}catch{}
    try{conn.close();}catch{}
  }
  return {processed,mailbox:user};
}

Deno.serve(async(req:Request)=>{
  if(req.method==="OPTIONS")return new Response("ok",{headers:cors});
  if(req.method!=="POST")return reply({error:"METHOD_NOT_ALLOWED"},405);
  if(!admin)return reply({error:"BACKEND_NOT_CONFIGURED"},503);
  let body:Record<string,unknown>;
  try{body=await req.json();}catch{return reply({error:"INVALID_JSON"},400);}
  const action=clean(body.action,40);
  try {
    if(action==="cron_sync") {
      if(!pub||req.headers.get("apikey")!==pub)return reply({error:"UNAUTHORIZED"},401);
      const mailbox=Deno.env.get("QBIT_SUPPORT_IMAP_USER")||"";
      const {data:syncState}=await admin.from("support_mailbox_state").select("last_synced_at").eq("mailbox",mailbox).maybeSingle();
      if(syncState?.last_synced_at&&Date.now()-Date.parse(syncState.last_synced_at)<45000)return reply({processed:0,skipped:true});
      return reply(await syncInbox());
    }
    const user=await getUser(req);
    if(!user)return reply({error:"AUTHENTICATED_ACCOUNT_REQUIRED"},401);
    const isStaff=await staff(user.id);

    if(action==="create_ticket") {
      const category=clean(body.category,32),subject=clean(body.subject,240),details=clean(body.details,12000);
      if(!categories.includes(category)||subject.length<4||details.length<12)return reply({error:"INVALID_TICKET_DETAILS"},400);
      const {data:ticket,error}=await admin.from("support_tickets").insert({
        requester_user_id:user.id,requester_name:clean(user.user_metadata?.full_name||user.user_metadata?.name,120)||null,
        requester_email:user.email,source:"form",category,subject,
        device_platform:["windows","android","web","other"].includes(clean(body.device_platform,24))?body.device_platform:"other",
        app_version:clean(body.app_version,40)||null
      }).select("id,ticket_number,subject,status,category,created_at").single();
      if(error)throw new Error("TICKET_CREATE_FAILED");
      await addMessage(ticket.id,{sender_type:"requester",sender_user_id:user.id,sender_email:user.email,body:details,channel:"form"});
      try{await mail(user.email!,"[QBIT-"+ticket.ticket_number+"] Recibimos tu consulta","Recibimos tu consulta sobre \""+subject+"\" y creamos el ticket #"+ticket.ticket_number+". Podés responder este correo o seguirlo desde QBIT Support.\n\nQBIT Support");}
      catch(e){console.error("[QBIT Support] Receipt mail failed",e instanceof Error?e.message:"unknown");}
      return reply({ticket},201);
    }
    if(action==="list_tickets") {
      let q=admin.from("support_tickets").select("id,ticket_number,requester_name,requester_email,subject,category,status,priority,source,device_platform,app_version,created_at,last_message_at,assigned_to").order("last_message_at",{ascending:false}).limit(100);
      if(!isStaff)q=q.eq("requester_user_id",user.id);
      const {data,error}=await q;if(error)throw new Error("TICKET_LIST_FAILED");
      return reply({tickets:data||[],is_staff:isStaff});
    }
    if(action==="get_ticket") {
      const id=clean(body.ticket_id,64);
      const {data:ticket,error}=await admin.from("support_tickets").select("*").eq("id",id).maybeSingle();
      if(error)throw new Error("TICKET_READ_FAILED");
      if(!ticket)return reply({error:"TICKET_NOT_FOUND"},404);
      if(!isStaff&&ticket.requester_user_id!==user.id)return reply({error:"FORBIDDEN"},403);
      let q=admin.from("support_messages").select("id,sender_type,sender_email,body,is_internal,channel,created_at").eq("ticket_id",id).order("created_at",{ascending:true});
      if(!isStaff)q=q.eq("is_internal",false);
      const {data:messages,error:messageError}=await q;if(messageError)throw new Error("MESSAGE_LIST_FAILED");
      return reply({ticket,messages:messages||[],is_staff:isStaff});
    }
    if(action==="reply") {
      const id=clean(body.ticket_id,64),message=clean(body.message,12000);
      if(message.length<2)return reply({error:"MESSAGE_TOO_SHORT"},400);
      const {data:ticket}=await admin.from("support_tickets").select("*").eq("id",id).maybeSingle();
      if(!ticket)return reply({error:"TICKET_NOT_FOUND"},404);
      if(!isStaff&&ticket.requester_user_id!==user.id)return reply({error:"FORBIDDEN"},403);
      const internal=isStaff&&body.internal===true;
      const saved=await addMessage(id,{sender_type:isStaff?"operator":"requester",sender_user_id:user.id,sender_email:user.email,body:message,is_internal:internal,channel:"dashboard"});
      if(isStaff&&!internal) {
        try{await mail(ticket.requester_email,"[QBIT-"+ticket.ticket_number+"] Re: "+ticket.subject,message+"\n\nRespondé este correo para continuar la conversación.\nQBIT Support");}
        catch(e){console.error("[QBIT Support] Reply email failed",e instanceof Error?e.message:"unknown");return reply({message:saved,warning:"MESSAGE_SAVED_EMAIL_FAILED"});}
        await admin.from("support_tickets").update({status:"waiting_for_user"}).eq("id",id);
      } else if(!isStaff&&["resolved","closed"].includes(ticket.status))await admin.from("support_tickets").update({status:"open"}).eq("id",id);
      return reply({message:saved});
    }
    if(action==="update_ticket") {
      if(!isStaff)return reply({error:"STAFF_ONLY"},403);
      const id=clean(body.ticket_id,64),updates:Record<string,unknown>={updated_at:new Date().toISOString()};
      if(statuses.includes(clean(body.status,32))){updates.status=body.status;updates.resolved_at=body.status==="resolved"?new Date().toISOString():null;}
      if(priorities.includes(clean(body.priority,16)))updates.priority=body.priority;
      if(Object.keys(updates).length===1)return reply({error:"NO_VALID_CHANGES"},400);
      const {data,error}=await admin.from("support_tickets").update(updates).eq("id",id).select("id,ticket_number,status,priority").maybeSingle();
      if(error)throw new Error("TICKET_UPDATE_FAILED");
      if(!data)return reply({error:"TICKET_NOT_FOUND"},404);
      return reply({ticket:data});
    }
    if(action==="sync_inbox") {
      if(!isStaff)return reply({error:"STAFF_ONLY"},403);
      return reply(await syncInbox());
    }
    return reply({error:"UNKNOWN_ACTION"},400);
  } catch(e) {
    const message=e instanceof Error?e.message:"INTERNAL_ERROR";
    console.error("[QBIT Support] Request failed",message);
    return reply({error:message},/SECRET_MISSING|BACKEND_NOT_CONFIGURED/.test(message)?503:500);
  }
});