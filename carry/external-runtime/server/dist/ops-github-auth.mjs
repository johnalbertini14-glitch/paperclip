import {execFileSync} from 'node:child_process';
import {secretService} from './services/secrets.js';
import {authorizationService} from './services/authorization.js';
export async function githubAuthEnvironment(db){
 const raw=execFileSync('node',['/paperclip/pcdeploy-helpers/board-request-prod.js','GET','/api/auth/get-session','null'],{encoding:'utf8',timeout:30000,stdio:['ignore','pipe','pipe']});
 const session=JSON.parse(raw);const actorId=session.response?.user?.id;
 if(session.httpStatus!==200 || !actorId)throw Error('Authenticated board user unavailable');
 const permission=await authorizationService(db).decide({actor:{type:'board',userId:actorId,source:'session'},action:'secrets:read',resource:{type:'company',companyId:'28db6ad9-3523-4af5-a3cc-bd827fcea251'}});
 if(!permission.allowed)throw Error('Board secret-read permission denied');
 const value=await secretService(db).resolveSecretValue('28db6ad9-3523-4af5-a3cc-bd827fcea251','74de9922-cab9-4b9c-81b4-c53001ca395f','latest',{accessContext:{consumerType:'system',consumerId:'paperclip-disk-guard',actorType:'user',actorId,configPath:'operator.paperclipDiskGuard.gitAuthorization'}});
 if(typeof value!=='string' || !value.length)throw Error('Registered GitHub credential unavailable');
 return {...process.env,GIT_OPTIONAL_LOCKS:'0',GIT_TERMINAL_PROMPT:'0',GIT_ASKPASS:'/bin/false',GH_PROMPT_DISABLED:'1',GIT_TRACE:'0',GIT_CURL_VERBOSE:'0',GIT_CONFIG_COUNT:'2',GIT_CONFIG_KEY_0:'http.https://github.com/.extraheader',GIT_CONFIG_VALUE_0:'AUTHORIZATION: basic '+Buffer.from('x-access-token:'+value).toString('base64'),GIT_CONFIG_KEY_1:'credential.helper',GIT_CONFIG_VALUE_1:''};
}
