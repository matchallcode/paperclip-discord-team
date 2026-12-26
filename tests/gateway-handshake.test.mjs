// Exercise the shipped SDK, not our injected mock Gateway. A TCP peer that
// accepts ClientHello without replying keeps the TLS handshake in flight.
// Backport source: paperclipai/paperclip v2026.1221.0, patches/@discordjs__ws@1.2.3.patch.
// Remove our patch when these regressions pass against the stock SDK.
import { strict as assert } from 'node:assert'
import { once } from 'node:events'
import { createServer } from 'node:net'
import { setTimeout as delay } from 'node:timers/promises'
import { test } from 'node:test'
import { DefaultWebSocketManagerOptions, WebSocketShard, WebSocketShardStatus } from '@discordjs/ws'

async function setup(t, retrieveSessionInfo = () => null) {
  const peers = []
  const server = createServer(peer => {
    peers.push(peer)
    peer.on('error', () => {})
    peer.resume()
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const shard = new WebSocketShard({
    options: {...DefaultWebSocketManagerOptions,
      gatewayInformation: {url: 'wss://127.0.0.1:' + server.address().port}},
    retrieveSessionInfo,
    updateSessionInfo: () => {}
  }, 0)
  const faults = []
  shard.on('socketError', error => faults.push(error))
  t.after(async () => {
    await shard.destroy()
    for (const peer of peers) peer.destroy()
    server.close()
  })
  return {server, shard, peers, faults}
}

test('destroying a connecting Gateway survives a late TLS reset and does not reconnect', {timeout:5000}, async t => {
  const {server, shard, peers, faults} = await setup(t)
  const incoming = once(server, 'connection')
  void shard.connect()
  const [peer] = await incoming
  assert.equal(shard.status, WebSocketShardStatus.Connecting)
  await shard.destroy({code:1000, reason:'stop during TLS setup'})
  peer.destroy()
  // The SDK's internal recovery backoff is 500 ms.
  await delay(700)
  assert.equal(shard.status, WebSocketShardStatus.Idle)
  assert.deepEqual(faults, [])
  assert.equal(peers.length, 1)
})

test('a live Gateway still reports the TLS error and reconnects once', {timeout:5000}, async t => {
  const {server, shard, peers, faults} = await setup(t)
  const incoming = once(server, 'connection')
  void shard.connect()
  const [peer] = await incoming
  const retry = once(server, 'connection')
  peer.destroy()
  await retry
  assert.equal(faults.length, 1)
  assert.equal(peers.length, 2)
  assert.equal(shard.status, WebSocketShardStatus.Connecting)
})

test('shutdown before session lookup completes fences the pending connection', {timeout:5000}, async t => {
  const lookup = Promise.withResolvers()
  const {shard, peers} = await setup(t, () => lookup.promise)
  void shard.connect()
  await shard.destroy()
  lookup.resolve(null)
  await delay(20)
  assert.equal(shard.status, WebSocketShardStatus.Idle)
  assert.deepEqual(peers, [])
})
