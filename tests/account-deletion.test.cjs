"use strict";
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const { spawn } = require("node:child_process");
const { once } = require("node:events");
const { WebSocket } = require("ws");
const { PrismaClient } = require("@prisma/client");
const { setTimeout: wait } = require("node:timers/promises");

if (process.env.NODE_ENV !== "test" || !/^postgresql:\/\/[^/]+@(?:127\.0\.0\.1|localhost):5432\/shlamp_delete_test$/.test(process.env.DATABASE_URL || "")) {
  throw new Error("Requires an isolated local shlamp_delete_test database");
}
const db = new PrismaClient();
const target = "http://127.0.0.1:18933";
const wsEndpoint = "ws://127.0.0.1:18933/ws/app";
const server = spawn(process.execPath, ["dist/server.js"], {
  env: { ...process.env, PORT: "18933", ACCESS_TOKEN_SECRET: crypto.randomBytes(36).toString("hex"),
    ADMIN_SETUP_KEY: crypto.randomBytes(30).toString("hex"), BCRYPT_ROUNDS:"8", RESEND_API_KEY:undefined, PASSWORD_RESET_FROM_EMAIL:undefined },
  stdio: ["ignore","ignore","pipe"]
});
server.stderr.on("data", b => { if (/Invalid environment|failed to start|cannot find module/i.test(b.toString())) console.error("service startup failed"); });
const password = crypto.randomBytes(18).toString("hex");
const op = { password, confirm:"DELETE" };
const http = (path, method, body, token) => fetch(target+path,{
  method, headers:{...(token?{Authorization:"Bearer "+token}:{}), "Content-Type":"application/json"},
  body:body ? JSON.stringify(body):undefined, signal:AbortSignal.timeout(12000)
});
const api = (session, body=op) => http("/api/me","DELETE",body,session.accessToken);
async function register() {
  const email = "qa-"+crypto.randomUUID()+"@example.invalid";
  const r = await http("/api/auth/register","POST",{email,password,displayName:"Test Fixture"});
  assert.equal(r.status,201,"registration");
  const {user, session} = await r.json();
  const home = await db.home.findFirstOrThrow({where:{ownerId:user.id}});
  return {user,session,home};
}
async function verifyDeleted(f) {
  const id = f.user.id;
  assert.equal(await db.user.count({where:{id}}),0);
  for (const table of ["refreshToken","passwordResetToken","homeMember","deviceCommand","activityEvent","authSession"]) {
    if (db[table]) assert.equal(await db[table].count({where:{userId:id}}),0,table);
  }
  assert.equal(await db.home.count({where:{ownerId:id}}),0);
  assert.equal((await http("/api/auth/login","POST",{email:f.user.email,password})).status,401);
  assert.equal((await http("/api/auth/refresh","POST",{refreshToken:f.session.refreshToken})).status,401);
  assert.equal((await http("/api/me","GET",undefined,f.session.accessToken)).status,401);
  assert.equal((await http("/api/homes","GET",undefined,f.session.accessToken)).status,401);
}
async function main(){
  for(let i=0;i<60;i++) {
    const service = await fetch(target+"/health").then(r=>r.json()).catch(()=>null);
    if (service?.accountDeletion === "receipt-v1") break;
    if (server.exitCode !== null || i===59) throw new Error("service did not start");
    await wait(250);
  }
  const a=await register(), b=await register();
  const token=a.session.accessToken;
  const uid=a.user.id;
  const lamp=await db.device.create({data:{lampId:"SH-TEST0123",deviceSecretHash:"fixture",ownerId:b.user.id,homeId:b.home.id,claimedAt:new Date()}});
  await db.homeMember.create({data:{userId:uid,homeId:b.home.id,role:"MEMBER"}});
  await db.room.create({data:{name:"Bedroom",homeId:a.home.id}});
  await db.passwordResetToken.create({data:{userId:uid,tokenHash:crypto.randomUUID(),expiresAt:new Date(Date.now()+60000)}});
  await db.activityEvent.create({data:{userId:uid,deviceId:lamp.id,homeId:b.home.id,type:"FIXTURE",payload:{test:true}}});
  await db.activityEvent.create({data:{userId:b.user.id,deviceId:lamp.id,homeId:b.home.id,type:"KEEP"}});
  await db.deviceCommand.create({data:{commandId:crypto.randomUUID(),deviceId:lamp.id,userId:uid,action:"setPower",expiresAt:new Date(Date.now()+60000)}});
  assert.equal((await http("/api/me","DELETE",op)).status,401);
  assert.equal((await api(a.session,{})).status,400);
  assert.equal((await api(a.session,{...op,password:"incorrect"})).status,403);
  assert.equal((await api(a.session,{...op,userId:b.user.id})).status,400);
  assert.equal((await api(b.session)).status,409);
  assert.equal((await db.device.findUniqueOrThrow({where:{id:lamp.id}})).ownerId,b.user.id);
  assert.equal((await http("/api/me","GET",undefined,token)).status,200);
  console.log("PASS credentials, confirmation, subject scoping, shared resources left intact");
  const ws = new WebSocket(wsEndpoint);
  const prompt=once(ws,"message",{signal:AbortSignal.timeout(5000)});
  await once(ws,"open");
  assert.equal(JSON.parse((await prompt)[0].toString()).type,"authRequired");
  const ready=once(ws,"message",{signal:AbortSignal.timeout(5000)});
  ws.send(JSON.stringify({type:"auth",token}));
  assert.equal(JSON.parse((await ready)[0].toString()).type,"authOk");
  const closed=once(ws,"close",{signal:AbortSignal.timeout(10000)});
  const reply=await api(a.session);
  assert.equal(reply.status,204);
  assert.equal(reply.headers.get("X-SH-Lamp-Account"),"deleted");
  assert.equal(await reply.text(),"");
  await closed;
  await verifyDeleted(a);
  assert.equal(await db.room.count({where:{homeId:a.home.id}}),0);
  assert.equal((await api(a.session)).status,401);
  assert.equal((await http("/api/me","GET",undefined,b.session.accessToken)).status,200);
  assert.equal(await db.activityEvent.count({where:{userId:b.user.id}}),1);
  assert.equal((await db.device.findUniqueOrThrow({where:{id:lamp.id}})).ownerId,b.user.id);
  const again=new WebSocket(wsEndpoint);
  await once(again,"open");
  const refused=once(again,"close",{signal:AbortSignal.timeout(6000)});
  again.send(JSON.stringify({type:"auth",token}));
  assert.equal((await refused)[0],4003);
  console.log("PASS atomic API deletion, closure of open websocket, old access, reset and refresh credentials, sign-in, shared owner and lamp");
  const c=await register();
  await db.homeMember.create({data:{userId:b.user.id,homeId:c.home.id,role:"MEMBER"}});
  assert.equal((await api(c.session)).status,409);
  assert.equal(await db.homeMember.count({where:{homeId:c.home.id}}),2);
  console.log("PASS protected shared home without devices");
  const d=await register();
  const webpage=await fetch(target+"/account-deletion");
  const html=await webpage.text();
  assert.ok(html.includes("SH Lamp") && html.includes("care@smarthandicrafts.com"));
  assert.ok(webpage.headers.get("content-security-policy").includes("frame-ancestors 'none'"));
  const cookie=webpage.headers.get("set-cookie").split(";")[0];
  const nonce=html.match(/name="nonce" value="([a-f0-9]{64})"/)[1];
  const submit=(data, value=cookie)=>fetch(target+"/account-deletion",{method:"POST",headers:{cookie:value},body:new URLSearchParams(data)});
  const form={email:d.user.email,...op,nonce};
  assert.equal((await submit(form,"")).status,400);
  assert.equal((await submit({...form,password:"incorrect"})).status,403);
  assert.equal((await submit({...form,confirm:""})).status,400);
  const done=await submit(form);
  assert.equal(done.status,200);
  assert.ok((await done.text()).includes("Your SH Lamp account was deleted"));
  await verifyDeleted(d);
  console.log("PASS signed-out web deletion, confirmation, CSRF and sign-in checks");
  const rollback = await register();
  await db.activityEvent.create({data:{userId:rollback.user.id, type:"PRESERVE_ON_ERROR"}});
  await db.$executeRawUnsafe('CREATE TABLE "TestDeletionHold" (account uuid REFERENCES "User"(id) ON DELETE RESTRICT)');
  await db.$executeRaw`INSERT INTO "TestDeletionHold" VALUES (${rollback.user.id}::uuid)`;
  const blocked = await api(rollback.session);
  assert.equal(blocked.status,500);
  assert.equal(blocked.headers.get("X-SH-Lamp-Account"),null);
  assert.equal(await db.activityEvent.count({where:{userId:rollback.user.id}}),1);
  assert.equal((await http("/api/me","GET",undefined,rollback.session.accessToken)).status,200);
  console.log("PASS simulated database failure rolled back without issuing a receipt");
  const e=await register();
  const responses=await Promise.all([api(e.session),api(e.session)]);
  assert.equal(responses.filter(r=>r.status===204).length,1);
  assert.ok(responses.every(r=>[204,401,403].includes(r.status)));
  await verifyDeleted(e);
  console.log("PASS exactly one receipt for concurrent requests");
}
main().then(()=>{console.log("SH_LAMP_DELETION_TESTS_PASS")}).catch(e=>{
  console.error(String(e.message).slice(0,160), e.stack?.split("\n").filter(l=>l.includes("account-deletion.test.cjs:")).slice(-2));
  process.exitCode=1;
}).finally(async()=>{server.kill("SIGTERM");await db.$disconnect();});
