import { describe, it, expect, vi } from 'vitest';
import { executeAgent } from '../nodes/TwoKw/operations/agent';

/** A queued response the fake HTTP helper throws instead of returning. */
class Rejection {
  constructor(readonly error: unknown) {}
}

function makeCtx(params: Record<string, unknown>, responses: unknown[] = []) {
  const queue = [...responses];
  const fn = vi.fn().mockImplementation(async () => {
    const next = queue.shift();
    if (next instanceof Rejection) throw next.error;
    return next;
  });
  const ctx: any = {
    helpers: { httpRequestWithAuthentication: fn },
    getCredentials: vi.fn().mockResolvedValue({ baseUrl: 'https://api.2kw.ai', apiKey: 'k' }),
    getNodeParameter: vi.fn((name: string, _i: number, fallback?: unknown) => {
      if (name in params) return params[name];
      if (fallback !== undefined) return fallback;
      throw new Error(`unexpected parameter ${name}`);
    }),
    getInputData: vi.fn().mockReturnValue([{ json: {} }]),
    getNode: vi.fn().mockReturnValue({ name: '2kw', typeVersion: 2 }),
  };
  return { ctx, fn };
}

const CR_ID = 'cr_0123456789abcdef0123456789abcdef';

function completed(overrides: Record<string, unknown> = {}) {
  return {
    id: 'resp_2',
    object: 'response',
    status: 'completed',
    model: 'agent/support',
    output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Done' }] }],
    usage: { input_tokens: 5, output_tokens: 3, total_tokens: 8 },
    conversation: { id: 'conv_1' },
    ...overrides,
  };
}

function limitPaused(overrides: Record<string, unknown> = {}) {
  return completed({
    id: 'resp_p',
    status: 'requires_action',
    output: [
      {
        type: 'message',
        role: 'assistant',
        phase: 'commentary',
        content: [{ type: 'output_text', text: 'Still looking.' }],
      },
      { type: 'backbone:continue_request', id: CR_ID },
    ],
    ...overrides,
  });
}

const sendParams = {
  agent: { mode: 'list', value: 'support' },
  label: { mode: 'list', value: '' },
  message: 'Check all ten customers',
};

const continueParams = {
  agent: { mode: 'list', value: 'support' },
  label: { mode: 'list', value: 'prod' },
  responseId: ' resp_p ',
  continueRequestId: ` ${CR_ID} `,
  continueAction: 'continue',
  continueOptions: {},
};

const bodyOf = (fn: ReturnType<typeof vi.fn>, call: number) => fn.mock.calls[call][1].body;

describe('Agent › Send Message › Pause at the limit (#1993)', () => {
  it('sends no pause_at_limit field when the option is off', async () => {
    const { ctx, fn } = makeCtx({ ...sendParams, options: {} }, [completed()]);

    await executeAgent.call(ctx, 0, 'sendMessage');

    expect(bodyOf(fn, 0)).not.toHaveProperty('pause_at_limit');
  });

  it('sends pause_at_limit: true when the option is on', async () => {
    const { ctx, fn } = makeCtx({ ...sendParams, options: { pauseAtLimit: true } }, [completed()]);

    await executeAgent.call(ctx, 0, 'sendMessage');

    expect(bodyOf(fn, 0).pause_at_limit).toBe(true);
  });

  it('sends no pause_at_limit on a continuation: the option is read on a turn\'s first request', async () => {
    const { ctx, fn } = makeCtx({ ...sendParams, options: { pauseAtLimit: true, previousResponseId: 'resp_0' } }, [completed()]);

    await executeAgent.call(ctx, 0, 'sendMessage');

    expect(bodyOf(fn, 0)).not.toHaveProperty('pause_at_limit');
  });

  it('ranks a continue request last: beside an approval it fails as an approval pause, and carries no continueRequestId', async () => {
    const approval = { type: 'backbone:approval_request', id: 'ap1', tool: 'update_po', status: 'in_progress' };
    const both = () => limitPaused({ output: [...limitPaused().output, approval] });

    const off = makeCtx({ ...sendParams, options: { pauseAtLimit: true } }, [both()]);
    await expect(executeAgent.call(off.ctx, 0, 'sendMessage')).rejects.toThrow('Agent paused for approval');

    const on = makeCtx({ ...sendParams, options: { pauseAtLimit: true, returnPausedRuns: true } }, [both()]);
    const [item] = await executeAgent.call(on.ctx, 0, 'sendMessage');
    expect(item.json).not.toHaveProperty('continueRequestId');
  });

  it('returns the pause with its continueRequestId when Return Paused Runs is on', async () => {
    const { ctx } = makeCtx({ ...sendParams, options: { pauseAtLimit: true, returnPausedRuns: true } }, [
      limitPaused(),
    ]);

    const [item] = await executeAgent.call(ctx, 0, 'sendMessage');

    expect(item.json).toMatchObject({
      text: '',
      commentary: ['Still looking.'],
      status: 'requires_action',
      responseId: 'resp_p',
      continueRequestId: CR_ID,
      pendingApprovals: [],
      pendingConnections: [],
      pendingInputs: [],
    });
  });

  it('fails the item naming Continue Run when Return Paused Runs is off', async () => {
    const { ctx } = makeCtx({ ...sendParams, options: { pauseAtLimit: true } }, [limitPaused()]);

    const error = await executeAgent.call(ctx, 0, 'sendMessage').catch((e: unknown) => e);

    expect((error as Error).message).toBe('The run paused at its limit; use Continue Run');
    expect((error as { description?: string }).description ?? '').toContain('resp_p');
  });

  it('adds no continueRequestId to a run that did not pause at its limit', async () => {
    const { ctx } = makeCtx({ ...sendParams, options: { pauseAtLimit: true } }, [completed()]);

    const [item] = await executeAgent.call(ctx, 0, 'sendMessage');

    expect(item.json).not.toHaveProperty('continueRequestId');
  });
});

describe('Agent › Continue Run (#1993)', () => {
  it.each(['continue', 'stop'] as const)('%s posts one answer item on the paused response, with no read first', async (action) => {
    const { ctx, fn } = makeCtx({ ...continueParams, continueAction: action }, [completed()]);

    const [item] = await executeAgent.call(ctx, 0, 'continueRun');

    expect(fn).toHaveBeenCalledTimes(1);
    const [, answer] = fn.mock.calls[0];
    expect(answer.method).toBe('POST');
    expect(answer.url).toBe('https://api.2kw.ai/v1/responses');
    expect(answer.body).toEqual({
      model: 'agent/support@prod',
      previous_response_id: 'resp_p',
      input: [{ type: 'backbone:continue_response', continue_request_id: CR_ID, action }],
    });
    expect(item.json).toMatchObject({ text: 'Done', status: 'completed', responseId: 'resp_2' });
  });

  it('returns a run that pauses again when Return Paused Runs is on', async () => {
    const again = limitPaused({ id: 'resp_q' });
    const { ctx } = makeCtx({ ...continueParams, continueOptions: { returnPausedRuns: true } }, [again]);

    const [item] = await executeAgent.call(ctx, 0, 'continueRun');

    expect(item.json).toMatchObject({ status: 'requires_action', responseId: 'resp_q', continueRequestId: CR_ID });
  });

  it('refuses a blank response id before any request', async () => {
    const { ctx, fn } = makeCtx({ ...continueParams, responseId: '  ' });

    await expect(executeAgent.call(ctx, 0, 'continueRun')).rejects.toThrow('Response ID is required');
    expect(fn).not.toHaveBeenCalled();
  });

  it('refuses a blank continue request id before any request', async () => {
    const { ctx, fn } = makeCtx({ ...continueParams, continueRequestId: '  ' });

    await expect(executeAgent.call(ctx, 0, 'continueRun')).rejects.toThrow('Continue Request ID is required');
    expect(fn).not.toHaveBeenCalled();
  });

  it('says so when the pause was already answered', async () => {
    const { ctx } = makeCtx(continueParams, [
      new Rejection({
        response: {
          status: 409,
          data: { error: { message: 'already answered', type: 'invalid_request_error', code: 'continue_already_sent' } },
        },
      }),
    ]);

    await expect(executeAgent.call(ctx, 0, 'continueRun')).rejects.toThrow(
      'Response resp_p was already continued or stopped',
    );
  });
});
