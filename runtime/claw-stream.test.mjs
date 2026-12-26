import test from 'node:test'
import assert from 'node:assert/strict'
import {clawStream} from './live.mjs'
test('OpenClaw updates arrive before the answer with arbitrary pipe boundaries',async()=>{
 const updates=[],stream=clawStream(s=>updates.push(s))
 stream.write('{"progre')
 stream.write('ss":"started"}\n{"progress":"model"}\n')
 await new Promise(setImmediate)
 assert.equal(updates.length,2)
 stream.write('{"progress":"reply"}\n{"progress":"completed"}\n{"answer":"好"}')
 assert.deepEqual(await stream.finish(),{answer:'好'})
 assert.equal(updates.length,4)
})
test('OpenClaw never mirrors provider payloads or unknown labels',async()=>{
 const seen=[],s=clawStream(x=>seen.push(x))
 for(const value of [{progress:'__proto__'},{progress:'private'},{progress:'model',raw:'private'}])s.write(JSON.stringify(value)+'\n')
 s.write('{"error":"openclaw_timeout"}\n')
 assert.deepEqual(await s.finish(),{error:'openclaw_timeout'})
 assert.deepEqual(seen,[])
 assert.throws(()=>s.write('{"answer":"extra"}\n'))
 assert.throws(()=>clawStream().write('x'.repeat(100001)))
})
test('SDK steps and aggregated counts are bounded and validated',async()=>{
 const seen=[],stream=clawStream(s=>seen.push(s))
 for(const row of [{progress:'queued'},{progress:'context_assembled'},{progress:'usage',input:20,output:2,turns:1,bridgeCalls:0},{progress:'usage',input:'hidden',turns:0,output:0,bridgeCalls:0},{answer:'ok'}])stream.write(JSON.stringify(row)+'\n')
 await stream.finish()
 assert.equal(seen.length,3)
 assert.match(seen[2],/20/)
})
