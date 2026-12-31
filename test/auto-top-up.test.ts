import { Wallet } from 'ethers'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { VeniceClient } from '../src/index'

const PRIVATE_KEY = Wallet.createRandom().privateKey
const CHAT = { model: 'm', messages: [{ role: 'user' as const, content: 'hi' }] }
const MAX_PAYMENTS = 5 // ends the endless loop these tests guard against

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status })
}

const insufficient = () => json({ currentBalanceUsd: 10, suggestedTopUpUsd: 25 }, 402)
const insufficientError = {
  code: 'INSUFFICIENT_BALANCE',
  details: { currentBalance: 10, suggestedAmount: 25 },
}

/** `answer` handles API requests and `pay` handles paid top-ups; both get the payments so far. */
function setup(answer: (payments: number) => Response, pay = (_payments: number) => json({ data: { newBalance: 10 } })) {
  const calls = { requests: 0, payments: 0 }
  vi.stubGlobal('fetch', async (url: string, init: RequestInit = {}) => {
    if (!url.endsWith('/x402/top-up')) {
      calls.requests++
      return answer(calls.payments)
    }
    if (!new Headers(init.headers).has('X-402-Payment')) {
      return json({
        x402Version: 2,
        accepts: [{
          network: 'eip155:8453',
          asset: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913',
          amount: '5000000',
          payTo: '0x2670B922ef37C7Df47158725C0CC407b5382293F',
        }],
      }, 402)
    }
    if (++calls.payments > MAX_PAYMENTS) throw new Error('too many payments')
    return pay(calls.payments)
  })

  const client = new VeniceClient(PRIVATE_KEY, { autoTopUp: { enabled: true, amount: 10 } })
  vi.spyOn(client.signer, 'signPayment').mockResolvedValue('payment')
  return { client, calls }
}

describe('VeniceClient auto top-up', () => {
  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })

  it('tops up once and repeats the request', async () => {
    const { client, calls } = setup(payments => (payments ? json({ id: 'ok' }) : insufficient()))

    await expect(client.chat(CHAT)).resolves.toEqual({ id: 'ok' })
    expect(calls).toEqual({ requests: 2, payments: 1 })
  })

  it('throws INSUFFICIENT_BALANCE when a 402 remains after the top-up', async () => {
    const { client, calls } = setup(insufficient)

    await expect(client.chat(CHAT)).rejects.toMatchObject(insufficientError)
    expect(calls).toEqual({ requests: 2, payments: 1 })
  })

  it('does not pay again when a 429 comes between the top-up and the next 402', async () => {
    vi.useFakeTimers()
    const answers = [json({}, 429), insufficient(), json({}, 429), insufficient()]
    const { client, calls } = setup(() => answers.shift() ?? insufficient())

    const result = expect(client.chat(CHAT)).rejects.toMatchObject(insufficientError)
    await vi.advanceTimersByTimeAsync(10_000)
    await result
    expect(calls).toEqual({ requests: 4, payments: 1 })
  })

  it('shares one top-up between requests made at the same time', async () => {
    const { client, calls } = setup(payments => (payments ? json({ id: 'ok' }) : insufficient()))

    await Promise.all(Array.from({ length: 5 }, () => client.chat(CHAT)))
    expect(calls).toEqual({ requests: 10, payments: 1 })
  })

  it('can top up again after a shared top-up fails', async () => {
    const { client, calls } = setup(
      payments => (payments > 1 ? json({ id: 'ok' }) : insufficient()),
      payments => (payments > 1 ? json({ data: { newBalance: 10 } }) : json({ error: 'refused' }, 400)),
    )

    const failed = await Promise.allSettled([client.chat(CHAT), client.chat(CHAT)])
    expect(failed).toMatchObject([{ reason: { code: 'TOP_UP_FAILED' } }, { reason: { code: 'TOP_UP_FAILED' } }])
    expect(calls.payments).toBe(1)

    await expect(client.chat(CHAT)).resolves.toEqual({ id: 'ok' })
    expect(calls.payments).toBe(2)
  })

  it('tops up again for a later request', async () => {
    let paidFor = 0
    const { client, calls } = setup(payments => (payments > paidFor ? json({ id: 'ok' }) : insufficient()))

    await client.chat(CHAT)
    paidFor = 1
    await client.chat(CHAT)
    expect(calls.payments).toBe(2)
  })

  it.each(['getBalance', 'getTransactions'] as const)('never tops up for %s', async method => {
    const { client, calls } = setup(insufficient)

    await expect(client[method]()).rejects.toMatchObject(insufficientError)
    expect(calls).toEqual({ requests: 1, payments: 0 })
  })
})
