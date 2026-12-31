import { Wallet } from 'ethers'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { VeniceClient } from '../src/index'

const PRIVATE_KEY = Wallet.createRandom().privateKey

const chatLine = (content: string) => `data: ${JSON.stringify({ choices: [{ delta: { content } }] })}`
const responsesLine = (delta: string) =>
  `event: response.output_text.delta\ndata: ${JSON.stringify({ type: 'response.output_text.delta', delta })}`

const streams = [
  {
    name: 'chatStream',
    line: chatLine,
    open: (client: VeniceClient) => client.chatStream({ model: 'm', messages: [{ role: 'user', content: 'hi' }] }),
  },
  {
    name: 'responses.stream',
    line: responsesLine,
    open: (client: VeniceClient) => client.responses.stream({ model: 'm', input: 'hi' }),
  },
]

function stubBody(chunks: Array<string | Uint8Array>) {
  const encoder = new TextEncoder()
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(typeof chunk === 'string' ? encoder.encode(chunk) : chunk)
      controller.close()
    },
  })
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(body)))
}

/** Collect the text and, if the stream throws, the error. */
async function collect(stream: AsyncIterable<string>) {
  const text: string[] = []
  try {
    for await (const chunk of stream) text.push(chunk)
  } catch (error) {
    return { text, error }
  }
  return { text }
}

describe.each(streams)('$name', ({ line, open }) => {
  afterEach(() => vi.unstubAllGlobals())

  it('yields the text of a normal stream', async () => {
    stubBody([': keepalive\n\n', `${line('one ')}\n\n${line('two')}\n\n`, 'data: [DONE]\n\n'])

    expect(await collect(open(new VeniceClient(PRIVATE_KEY)))).toEqual({ text: ['one ', 'two'] })
  })

  it('throws an error sent in the middle of the stream', async () => {
    const error = { message: 'Model is overloaded', type: 'server_error', code: 'model_overloaded', retry_after: 30 }
    stubBody([`${line('one ')}\n\n`, `data: ${JSON.stringify({ error })}\n\n`, 'data: [DONE]\n\n'])

    const result = await collect(open(new VeniceClient(PRIVATE_KEY)))

    expect(result.text).toEqual(['one '])
    expect(result.error).toMatchObject({
      name: 'VeniceError',
      code: 'STREAM_ERROR',
      message: 'Model is overloaded',
      details: error,
    })
  })

  it('keeps text that contains [DONE]', async () => {
    stubBody([`${line('ends with [DONE]')}\n\n`, 'data: [DONE]\n\n'])

    expect(await collect(open(new VeniceClient(PRIVATE_KEY)))).toEqual({ text: ['ends with [DONE]'] })
  })

  it('keeps a last line without a newline', async () => {
    stubBody([`${line('one ')}\n\n`, line('two')])

    expect(await collect(open(new VeniceClient(PRIVATE_KEY)))).toEqual({ text: ['one ', 'two'] })
  })

  it('reads fields without a space after the colon', async () => {
    stubBody([`${line('one').replace(/^(event|data): /gm, '$1:')}\n\n`])

    expect(await collect(open(new VeniceClient(PRIVATE_KEY)))).toEqual({ text: ['one'] })
  })

  it('reads CRLF lines and characters split across chunks', async () => {
    const bytes = new TextEncoder().encode(`${line('é€😀')}\n\ndata: [DONE]\n\n`.replace(/\n/g, '\r\n'))
    stubBody(Array.from(bytes, byte => Uint8Array.of(byte)))

    expect(await collect(open(new VeniceClient(PRIVATE_KEY)))).toEqual({ text: ['é€😀'] })
  })

  it('cancels the response body when the caller stops early', async () => {
    const cancel = vi.fn()
    const body = new ReadableStream<Uint8Array>({
      pull: controller => controller.enqueue(new TextEncoder().encode(`${line('x')}\n\n`)),
      cancel,
    })
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(body)))

    for await (const _ of open(new VeniceClient(PRIVATE_KEY))) break

    expect(cancel).toHaveBeenCalledTimes(1)
  })
})

describe('responses.stream error events', () => {
  afterEach(() => vi.unstubAllGlobals())

  it.each([
    ['response.failed', { response: { status: 'failed', error: { code: 'server_error', message: 'Model crashed' } } }],
    ['error', { code: 'server_error', message: 'Model crashed' }],
  ])('throws on %s', async (type, payload) => {
    stubBody([
      `${responsesLine('one ')}\n\n`,
      `event: ${type}\ndata: ${JSON.stringify({ type, ...payload })}\n\n`,
      'data: [DONE]\n\n',
    ])

    const result = await collect(new VeniceClient(PRIVATE_KEY).responses.stream({ model: 'm', input: 'hi' }))

    expect(result.text).toEqual(['one '])
    expect(result.error).toMatchObject({
      code: 'STREAM_ERROR',
      message: 'Model crashed',
      details: { code: 'server_error' },
    })
  })
})
