import {expect,test} from "vitest";
import {collectBotTokens} from "../src/cli.js";
import {validateConfig, getEnabledBots} from "../src/config.js";
import {createTestConfig,createTestEnv} from "./helpers/fixtures.js";

test("optional direct transports are unique and have no local board agent",()=>{
  const config=createTestConfig(), env=createTestEnv();
  const roles=["claw","dot","dot2","grok","qwen"] as const;
  for (const [i,role] of roles.entries()){
    const tokenEnv="TEST_DISCORD_"+role.toUpperCase();
    env[tokenEnv]="dummy-for-"+role;
    const id="700000000000000000"+i;
    config.bots[role]={role,displayName:role,tokenEnv,enabled:true,
      applicationId:id,botUserId:id,hasMessageContentIntent:false};
  }
  expect(getEnabledBots(validateConfig(config,{env})).slice(-roles.length).map(b=>b.role)).toEqual(roles);
  for (const role of roles){
    config.bots[role]!.paperclipAgentId="invalid";
    expect(()=>validateConfig(config,{env})).toThrow(/cannot bind/);
    delete config.bots[role]!.paperclipAgentId;
  }
  config.bots.qwen!.botUserId=config.bots.grok!.botUserId;
  expect(()=>validateConfig(config,{env})).toThrow(/Duplicate Discord botUserId/);
});


test("Qwen uses a dedicated token in the shared supervisor and can be disabled",()=>{
  const config=createTestConfig(), env=createTestEnv();
  const id="7000000000000000005", tokenEnv="DISCORD_BOT_TOKEN_QWEN";
  config.bots.qwen={role:"qwen",displayName:"Qwen4",tokenEnv,enabled:true,
    applicationId:id,botUserId:id,hasMessageContentIntent:false};
  env[tokenEnv]="dummy-for-qwen";
  expect(collectBotTokens(validateConfig(config,{env}),env).qwen).toBe(env[tokenEnv]);
  env[tokenEnv]=env[config.bots.codex.tokenEnv]!;
  expect(()=>validateConfig(config,{env})).toThrow(/shared tokens are forbidden/);
  config.bots.qwen.enabled=false;
  delete env[tokenEnv];
  expect(collectBotTokens(validateConfig(config,{env}),env).qwen).toBeUndefined();
});
