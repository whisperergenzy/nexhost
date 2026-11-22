require("dotenv").config();
const fs=require("node:fs");
const path=require("node:path");
const crypto=require("node:crypto");
const {Client}=require("pg");
const {spawnSync}=require("node:child_process");
function hashFile(file){return new Promise((resolve,reject)=>{const h=crypto.createHash("sha256"),s=fs.createReadStream(file);s.on("error",reject);s.on("data",d=>h.update(d));s.on("end",()=>resolve(h.digest("hex")));});}
async function main(){
 const fileArg=process.argv.find(a=>a.startsWith("--file="));
 const targetUrl=process.env.NEXHOST_RESTORE_TEST_DATABASE_URL;
 const sourceUrl=process.env.DATABASE_URL;
 if(!fileArg||!targetUrl||!sourceUrl) throw new Error("Specify --file=/path/to/dump and set DATABASE_URL plus NEXHOST_RESTORE_TEST_DATABASE_URL.");
 const dump=path.resolve(fileArg.slice(7));
 if(!fs.existsSync(dump)||!fs.lstatSync(dump).isFile()||fs.lstatSync(dump).isSymbolicLink()) throw new Error("Backup must be a regular file.");
 const source=new URL(sourceUrl), target=new URL(targetUrl);
 const sourcePort=source.port||"5432", targetPort=target.port||"5432";
 if(source.pathname===target.pathname&&source.hostname.toLowerCase()===target.hostname.toLowerCase()&&sourcePort===targetPort) throw new Error("Restore target must be a different database from DATABASE_URL.");
 const sidecar=dump+".sha256";
 if(!fs.existsSync(sidecar)||!fs.lstatSync(sidecar).isFile()||fs.lstatSync(sidecar).isSymbolicLink()) {
  throw new Error("A regular SHA-256 sidecar is required for restore rehearsal.");
 }
 const sidecarText=fs.readFileSync(sidecar,"utf8").trim();
 const match=sidecarText.match(/^([a-f0-9]{64})\s+(.+)$/i);
 if(!match||match[2]!==path.basename(dump)) throw new Error("Backup SHA-256 sidecar format or filename is invalid.");
 const actual=await hashFile(dump);
 if(match[1].toLowerCase()!==actual) throw new Error("Backup SHA-256 sidecar mismatch.");
 const list=spawnSync("pg_restore",["--list",dump],{encoding:"utf8",stdio:["ignore","pipe","pipe"]});
 if(list.error||list.status!==0) throw new Error("Backup listing validation failed: "+(list.stderr||list.error?.message||list.status));
 const apply=process.argv.includes("--apply");
 console.log("Backup:",dump,"\nRestore target:",target.hostname+target.pathname);
 if(!apply){console.log("Dry run. Add --apply to restore to the separate test DB, only if it is empty.");return;}
 const client=new Client({connectionString:targetUrl,ssl:process.env.DATABASE_SSL==="true"?{rejectUnauthorized:true}:undefined});
 await client.connect();
 try{
  const r=await client.query(`
   SELECT (
    (SELECT count(*) FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
     WHERE n.nspname='public' AND c.relkind IN ('r','p','v','m','S','f')) +
    (SELECT count(*) FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname='public') +
    (SELECT count(*) FROM pg_type t JOIN pg_namespace n ON n.oid=t.typnamespace
     WHERE n.nspname='public' AND t.typtype <> 'p')
   )::int AS objects
  `);
  if(Number(r.rows[0].objects)!==0) throw new Error("Restore target has existing public schema objects; refusing to restore.");
 }finally{await client.end();}
 const result=spawnSync("pg_restore",["--exit-on-error","--single-transaction","--no-owner","--no-privileges","--dbname",targetUrl,dump],{stdio:"inherit"});
 if(result.error) throw result.error;
 if(result.status!==0) throw new Error("pg_restore failed with status "+result.status);
 console.log("Restore completed into the isolated target. Validate application-level data and behavior before treating this as a successful rehearsal.");
}
if(require.main===module){main().catch(e=>{console.error("[RESTORE REHEARSAL]",e.message);process.exitCode=1;});}
