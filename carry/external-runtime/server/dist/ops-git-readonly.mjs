import {createDb} from '@paperclipai/db';
import {execFileSync,spawnSync} from 'node:child_process';
import {githubAuthEnvironment} from './ops-github-auth.mjs';
try{
 const args=process.argv.slice(2);
 if(args[0]!=='-C' || !args[1]?.startsWith('/paperclip/') || args[2]!=='ls-remote' || !args.includes('origin'))throw Error('Unsupported operator Git command');
 const raw=execFileSync('git',['-C',args[1],'remote','get-url','origin'],{encoding:'utf8',timeout:15000,stdio:['ignore','pipe','pipe']}).trim();
 const url=new URL(raw);
 if(url.protocol!=='https:' || url.hostname!=='github.com')throw Error('External GitHub origin required');
 const db=createDb('postgres://paperclip@127.0.0.1:54330/paperclip');
 const env=await githubAuthEnvironment(db);
 const r=spawnSync('git',args,{encoding:'utf8',timeout:60000,env,maxBuffer:16*1024*1024});
 await new Promise(resolve=>process.stdout.write(JSON.stringify({operatorGit:true,ok:r.status===0,status:r.status,stdout:r.status===0?r.stdout:'',credentialName:'GH_TOKEN_FULL',secretValuePrinted:false})+'\n',resolve));
 process.exit(r.status===0?0:1);
}catch(error){
 const controlled=['Authenticated board user unavailable','Board secret-read permission denied','Registered GitHub credential unavailable'];
 const detail=controlled.includes(error?.message)?error.message:'native credential-backed Git verification unavailable';
 console.log(JSON.stringify({operatorGit:true,ok:false,error:detail,secretContentEmitted:false}));process.exit(1);
}
