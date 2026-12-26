import {test} from 'node:test'
import assert from 'node:assert/strict'
import {isBuild} from './planner.mjs'
import {parseRepo} from './repo.mjs'
test('a work split and Node builtin imports leave the original repo intact',()=>{
 const s='请开发：example/demo src/status.mjs tests/status.test.mjs 双方分别实现和测试，使用 node:test 和 node:assert/strict。'
 assert.equal(isBuild(s),true)
 assert.equal(isBuild('先讨论，别实现这个功能'),false)
 assert.deepEqual(parseRepo(s),{repo:'example/demo',source:'src/status.mjs',test:'tests/status.test.mjs'})
 assert.deepEqual(parseRepo('开发 src/status.mjs tests/status.test.mjs'),{invalid:true})
})
