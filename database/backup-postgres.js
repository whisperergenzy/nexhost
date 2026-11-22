require("dotenv").config();
const fs=require("node:fs");
const path=require("node:path");
const crypto=require("node:crypto");
const {spawnSync}=require("node:child_process");
function hashFile(file){return new Promise((resolve,reject)=>{const h=crypto.createHash("sha256");const s=fs.createReadStream(file);s.on("error",reject);s.on("data",d=>h.update(d));s.on("end",()=>resolve(h.digest("hex")));});}
async function main(){
 const dir=process.env.NEXHOST_BACKUP_DIR;
 if(!dir||!process.env.DATABASE_URL) throw new Error("NEXHOST_BACKUP_DIR and DATABASE_URL are required.");
 const root=path.resolve(dir);
 const stat=fs.lstatSync(root);
 if(!stat.isDirectory()||stat.isSymbolicLink()) throw new Error("Backup directory must be a real existing directory.");
 const apply=process.argv.includes("--apply"), stamp=new Date().toISOString().replace(/[:.]/g,"-");
 const out=path.join(root,"nexhost-postgres-"+stamp+".dump"), tmp=out+".partial";
 console.log("Backup output:",out);
 if(!apply){console.log("Dry run. Add --apply to execute pg_dump and validate via pg_restore --list.");return;}
 if(fs.existsSync(out)||fs.existsSync(tmp)) throw new Error("Refusing to overwrite backup.");
 const dump=spawnSync("pg_dump",["--format=custom","--no-owner","--no-privileges","--file",tmp,process.env.DATABASE_URL],{stdio:"inherit"});
 if(dump.error) throw dump.error;
 if(dump.status!==0) throw new Error("pg_dump failed with status "+dump.status);
 if(!fs.existsSync(tmp)||fs.statSync(tmp).size===0) throw new Error("Dump artifact is missing or empty.");
 const list=spawnSync("pg_restore",["--list",tmp],{encoding:"utf8",stdio:["ignore","pipe","pipe"]});
 if(list.error||list.status!==0) throw new Error("pg_restore list validation failed: "+(list.stderr||list.error?.message||list.status));
 const digest=await hashFile(tmp);
 fs.renameSync(tmp,out);
 fs.writeFileSync(out+".sha256",digest+"  "+path.basename(out)+"\n",{flag:"wx",mode:0o600});
 console.log("Backup structurally verified. SHA-256:",digest);
 console.log("Restore rehearsal remains separate: use an isolated empty test database.");
}
if(require.main===module){main().catch(e=>{console.error("[POSTGRES BACKUP]",e.message);process.exitCode=1;});}
