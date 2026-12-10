// Scoped caller of the deployed native terminal-workspace reaper; no lifecycle rules replaced.
import {createDb, executionWorkspaces} from '@paperclipai/db';
import {and, inArray, sql} from 'drizzle-orm';
import {executionWorkspaceService} from './services/execution-workspaces.js';
import {execFileSync} from 'node:child_process';
import fs from 'node:fs';
import {githubAuthEnvironment} from './ops-github-auth.mjs';
const checkOnly=process.argv[2]==='--check-only';
const preserve=process.argv[2]==='--preserve-untracked';
const ids=process.argv.slice(checkOnly||preserve?3:2);
if (!ids.length || ids.some(x=>!/^[0-9a-f-]{36}$/.test(x))) throw Error('exact workspace IDs required');
const db=createDb('postgres://paperclip@127.0.0.1:54330/paperclip');
for(let pass=0;pass<2;pass++) {
 for(const id of ids){
  const request=(p)=>JSON.parse(execFileSync('node',['/paperclip/pcdeploy-helpers/board-request-prod.js','GET',p,'null'],{encoding:'utf8',timeout:60000}));
  const wr=request(`/api/execution-workspaces/${id}`);const w=wr.response;
  if(wr.httpStatus!==200)throw Error('authenticated workspace read failed');
  if(['archived','closed'].includes(w.status)){
   if(!w.cwd || fs.existsSync(w.cwd))throw Error('Closed workspace directory present or unknown; retain for explicit qualified cleanup');
   continue;
  }
  const rr=request(`/api/execution-workspaces/${id}/close-readiness`);const r=rr.response;
  if(rr.httpStatus!==200 || !(['ready','ready_with_warnings'].includes(r.state) && r.git?.isMergedIntoBase===true) || r.isDestructiveCloseAllowed!==true || r.git?.hasDirtyTrackedFiles!==false || (!preserve && r.git?.hasUntrackedFiles!==false) || r.runtimeServices?.length || r.linkedIssues.some(i=>!i.isTerminal))throw Error('native safety preflight refused');
  const cwd=w.cwd;
  if(!cwd || !['/paperclip/repos/RevCortex/.paperclip/worktrees/','/paperclip/worktrees/'].some(p=>cwd.startsWith(p)))throw Error('outside approved worktree roots');
  const live=await db.execute(sql`select h.id from heartbeat_runs h left join agent_wakeup_requests awr on awr.id=h.wakeup_request_id where h.status in ('running','queued','scheduled_retry') and exists (select 1 from issues i where (i.execution_workspace_id=${id}::uuid or i.id=${w.sourceIssueId}::uuid) and (i.id=h.native_issue_id or i.id::text=awr.payload->>'issueId' or h.id=i.checkout_run_id or h.id=i.execution_run_id)) limit 1`);
  if(live.length)throw Error('live linked run preserved');
  for(const p of fs.readdirSync('/proc').filter(n=>/^\d+$/.test(n))){
   const paths=[`/proc/${p}/cwd`,`/proc/${p}/exe`];
   try{paths.push(...fs.readdirSync(`/proc/${p}/fd`).map(f=>`/proc/${p}/fd/${f}`));}catch{}
   for(const path of paths){try{const v=fs.readlinkSync(path);if(v===cwd || v.startsWith(cwd+'/'))throw Error('process reference preserved');}catch(e){if(e.message==='process reference preserved')throw e;}}
   for(const leaf of ['maps','cmdline']){try{if(fs.readFileSync(`/proc/${p}/${leaf}`,'utf8').includes(cwd))throw Error('process reference preserved');}catch(e){if(e.message==='process reference preserved')throw e;}}
  }
  let visited=0;const deadline=Date.now()+20000;
  const scan=p=>{for(const e of fs.readdirSync(p,{withFileTypes:true})){
   if(++visited>80000 || Date.now()>deadline)throw Error('bounded preservation scan exceeded');
   if(e.isSymbolicLink())continue;
   if(['node_modules','.git','.venv'].includes(e.name))continue;
   const lower=e.name.toLowerCase();
   if((lower.startsWith('.'+'env') && !/example|sample|template/.test(lower)) || /^(auth\.json|master\.key|credentials|secrets)$/.test(lower) || (e.isDirectory() && /^(backups?|.*\.backup)$/.test(lower)) || /\.(pem|key)$/.test(lower))throw Error('secret or backup name preserved');
   if(e.isDirectory())scan(p+'/'+e.name);
  }};scan(cwd);
  const gitEnv=await githubAuthEnvironment(db);
  const git=(args,repo=cwd)=>{try{return execFileSync('git',['-C',repo,...args],{encoding:'utf8',timeout:45000,stdio:['ignore','pipe','pipe'],env:gitEnv}).trim();}catch{throw Error('Git verification failed; retain workspace');}};
  let remoteRepo=cwd,external=false;
  for(let hop=0;hop<5;hop++){
   const value=git(['remote','get-url','origin'],remoteRepo);
   if(value.startsWith('/')){remoteRepo=value;continue;}
   if(value.startsWith('file://')){remoteRepo=value.slice(7);continue;}
   if(/^(https:\/\/(?:[^/]+@)?github[.]com\/|ssh:\/\/git@github[.]com\/|git@github[.]com:)/.test(value)){external=true;break;}
   throw Error('Origin is not a verified external GitHub remote');
  }
  if(!external)throw Error('Origin chain did not reach external remote');
  const head=git(['rev-parse','HEAD']);
  const remote=git(['ls-remote','--heads','origin'],remoteRepo).split('\n').map(l=>l.split(/\s+/)[0]);
  const containing=git(['for-each-ref','--contains',head,'--format=%(objectname)','refs/remotes','refs/heads']).split('\n');
  const pushed=remote.some(tip=>tip===head || containing.includes(tip));
  if(!pushed)throw Error('HEAD not contained in currently advertised remote heads');
  if(preserve && r.git.hasUntrackedFiles && git(['ls-files','--others','--exclude-standard','-z'])){
   const paths=git(['ls-files','--others','--exclude-standard','-z']).split('\0').filter(Boolean);
   const root='/paperclip/ops-data/disk-preserved-20261117/'+id;
   const entries=paths.map(p=>{if(p.startsWith('/')||p.split('/').includes('..'))throw Error('unsafe untracked path');const stat=fs.lstatSync(cwd+'/'+p);if(!stat.isFile())throw Error('nonregular untracked preserved in place');return {path:p,size:stat.size,ino:stat.ino};});
   fs.mkdirSync(root,{recursive:true,mode:0o700});
   if(fs.existsSync(root+'/manifest.json'))throw Error('existing preservation manifest');
   fs.writeFileSync(root+'/manifest.json',JSON.stringify({workspace:id,cwd,head,entries},null,2),{mode:0o600});
   for(const e of entries){const src=cwd+'/'+e.path,dst=root+'/'+e.path;const st=fs.lstatSync(src);if(st.ino!==e.ino || st.size!==e.size || fs.existsSync(dst))throw Error('preservation identity drift');fs.mkdirSync(dst.substring(0,dst.lastIndexOf('/')),{recursive:true,mode:0o700});fs.renameSync(src,dst);if(fs.statSync(dst).ino!==e.ino || fs.existsSync(src))throw Error('preservation readback failed');}
   console.log(JSON.stringify({preserved:id,files:entries.length,bytes:entries.reduce((n,e)=>n+e.size,0),root}));
   if(git(['status','--porcelain','--untracked-files=all']))throw Error('fresh post-preservation Git state refused');
  }
  console.log(JSON.stringify({preflight:id,pass,head,pushed,visited}));
 }
 if(checkOnly)process.exit(0);
 let scoped=false;
 // Restrict only the native sweep candidate SELECT. All transactional gates, locks,
 // fresh generation/timestamp checks, run checks and teardown remain native.
 const narrow=new Proxy(db,{get(target,prop){
  if(prop!=='select') {const v=Reflect.get(target,prop);return typeof v==='function'?v.bind(target):v;}
  return (...args)=>{
   const selection=target.select(...args);
   return new Proxy(selection,{get(s,key){
    if(key!=='from'){const v=Reflect.get(s,key);return typeof v==='function'?v.bind(s):v;}
    return table=>{
     const builder=s.from(table);
     if(table!==executionWorkspaces || scoped)return builder;
     scoped=true;
     return new Proxy(builder,{get(b,k){
      if(k==='where')return condition=>b.where(and(condition,inArray(executionWorkspaces.id,ids)));
      const v=Reflect.get(b,k);return typeof v==='function'?v.bind(b):v;
     }});
    };
   }});
  };
 }});
 const service=executionWorkspaceService(narrow,{workspaceReaperCooldownDays:0});
 const result=await service.sweepTerminalWorkspaces(ids.length+1, undefined, { compact: false });
 console.log(JSON.stringify({pass,ids,result}));
}
process.exit(0);
