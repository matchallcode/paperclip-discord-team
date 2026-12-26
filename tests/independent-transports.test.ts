import {expect,test} from "vitest";
import {validateConfig, getEnabledBots} from "../src/config.js";
import {createTestConfig,createTestEnv} from "./helpers/fixtures.js";

test("optional direct transports are unique and have no local board agent",()=>{
  const config=createTestConfig(), env=createTestEnv();
  const roles=["claw","dot","dot2"] as const;
  for (const [i,role] of roles.entries()){
    const tokenEnv="TEST_DISCORD_"+role.toUpperCase();
    env[tokenEnv]="dummy-for-"+role;
    const id="700000000000000000"+i;
    config.bots[role]={role,displayName:role,tokenEnv,enabled:true,
      applicationId:id,botUserId:id,hasMessageContentIntent:false};
  }
  expect(getEnabledBots(validateConfig(config,{env})).slice(-3).map(b=>b.role)).toEqual(roles);
  config.bots.dot2!.paperclipAgentId="invalid";
  expect(()=>validateConfig(config,{env})).toThrow(/cannot bind/);
});
