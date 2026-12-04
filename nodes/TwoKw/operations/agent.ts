import {
  IDataObject,
  IExecuteFunctions,
  INodeExecutionData,
  NodeOperationError,
} from 'n8n-workflow';
import { apiRequest, extractResourceId } from '../transport';
import {
  answerUrlFor,
  chatOriginFor,
  connectionsPhrase,
  inputLabelsPhrase,
  pendingConnectionsOf,
  pendingInputsOf,
} from './connect-pause';

type ConversationMode = 'plan' | 'ask' | 'auto';

interface RunOptions {
  returnPausedRuns?: boolean;
  simplify?: boolean;
  /** Absent unless the workflow added the option. */
  mode?: ConversationMode;
}

interface SendMessageOptions extends RunOptions {
  binaryProperties?: string;
  conversationId?: string;
  previousResponseId?: string;
  pauseAtLimit?: boolean;
}

interface OutputItem {
  type?: string;
  role?: string;
  /** `commentary` on a message said on the way to a tool call. */
  phase?: string;
  content?: { type?: string; text?: string }[];
  id?: string;
  tool?: string;
  name?: string;
  status?: string;
  arguments?: string;
  policy_class?: string;
  reason?: string | null;
  call_id?: string;
  server_label?: string;
  host?: string;
  destinations?: string[];
  /** `backbone:ui`: `table` or `chart`, and its validated props. */
  component?: string;
  schema_version?: number;
  props?: IDataObject;
}

export interface AgentResponse {
  id: string;
  status: string;
  model?: string;
  output?: OutputItem[];
  usage?: IDataObject | null;
  incomplete_details?: { reason?: string } | null;
  conversation?: { id?: string } | null;
  conversation_mode?: string | null;
}

interface UploadedFile {
  id: string;
  filename?: string;
}

/** A `GET /v1/agents/{agentId}/approvals` row; only the fields a decision needs. */
interface ApprovalRow {
  id?: string;
  responseId?: string;
  hmac?: string;
  policyClass?: string;
  tool?: string;
}

interface Page<T> {
  content?: T[];
  last?: boolean;
}

/** `agent/<ref>` at the latest label (`agent/<ref>@` if the ref contains `@`), or `agent/<ref>@<label>`. */
export function buildAgentModel(ref: string, label: string): string {
  if (label) return `agent/${ref}@${label}`;
  return ref.includes('@') ? `agent/${ref}@` : `agent/${ref}`;
}

/**
 * The answer and what the agent said on its way to it: the answer
 * is the last assistant `message`, unless the server marked it `commentary` (a turn that paused on
 * the way has no answer yet); every other assistant message is commentary. Each message's
 * `output_text` parts are joined; the resource has no `output_text` field.
 */
export function responseText(response: AgentResponse): { text: string; commentary: string[] } {
  const messages = (response.output ?? []).filter((item) => item.type === 'message' && item.role === 'assistant');
  const last = messages[messages.length - 1];
  const answered = last !== undefined && last.phase !== 'commentary';
  const commentary = (answered ? messages.slice(0, -1) : messages).map(messageText).filter((text) => text !== '');
  return { text: answered ? messageText(last) : '', commentary };
}

function messageText(item: OutputItem): string {
  const parts: string[] = [];
  for (const part of item.content ?? []) {
    if (part.type === 'output_text' && typeof part.text === 'string') parts.push(part.text);
  }
  return parts.join('\n\n');
}

async function uploadAttachments(
  ctx: IExecuteFunctions,
  itemIndex: number,
  binaryProperties: string,
): Promise<{ type: 'input_file'; file_id: string; filename: string }[]> {
  const names = binaryProperties
    .split(',')
    .map((n) => n.trim())
    .filter((n) => n.length > 0);
  const item = ctx.getInputData()[itemIndex];

  // Validate every property before the first upload, so a typo never leaves
  // half the files uploaded for a turn that is not sent.
  const entries = names.map((name) => {
    const entry = item.binary?.[name];
    if (!entry) {
      throw new NodeOperationError(
        ctx.getNode(),
        `Binary property "${name}" not found on input item`,
        { itemIndex },
      );
    }
    return { name, entry };
  });

  const parts: { type: 'input_file'; file_id: string; filename: string }[] = [];
  for (const { name, entry } of entries) {
    const buffer = await ctx.helpers.getBinaryDataBuffer(itemIndex, name);
    const filename = entry.fileName ?? name;
    const file = await apiRequest<UploadedFile>(ctx, 'POST', '/v1/files', {
      formData: { purpose: 'agent_input' },
      binary: {
        fieldName: 'file',
        buffer,
        filename,
        mimeType: entry.mimeType ?? 'application/octet-stream',
      },
    });
    parts.push({ type: 'input_file', file_id: file.id, filename: file.filename ?? filename });
  }
  return parts;
}

const APPROVAL_REQUEST = 'backbone:approval_request';
const APPROVAL_RESPONSE = 'backbone:approval_response';
const CONTINUE_REQUEST = 'backbone:continue_request';
const CONTINUE_RESPONSE = 'backbone:continue_response';
const MODE_ITEM = 'backbone:mode';
const CONVERSATION_MODES: readonly string[] = ['plan', 'ask', 'auto'];

/** The `backbone:mode` item (S1 D7), appended last; nothing when the option was not added. */
function modeItems(mode: ConversationMode | undefined): IDataObject[] {
  return mode ? [{ type: MODE_ITEM, mode }] : [];
}

/** The echoed `conversation_mode`; an absent key or any other value reads as null. */
function conversationModeOf(response: AgentResponse): string | null {
  const raw = response.conversation_mode;
  return typeof raw === 'string' && CONVERSATION_MODES.includes(raw) ? raw : null;
}

/**
 * Approval requests still waiting for a decision. Requests the auto-approver or a
 * conversation grant already decided carry another status and are not pending.
 */
function pendingApprovalItems(response: AgentResponse): OutputItem[] {
  return (response.output ?? []).filter(
    (item) => item.type === APPROVAL_REQUEST && item.status === 'in_progress',
  );
}

/**
 * The id of the newest `backbone:continue_request` of a run paused at its limit (#1993), as the surface reads it.
 * It ranks last, as in the web chat: while a question, an approval, a connector or a client tool call is open,
 * that pause is answered first and this returns undefined.
 */
function continueRequestId(response: AgentResponse): string | undefined {
  const output = response.output ?? [];
  const othersOpen =
    pendingInputsOf(response.output).length > 0 ||
    pendingApprovalItems(response).length > 0 ||
    pendingConnectionsOf(response.output).length > 0 ||
    output.some((item) => item.type === 'function_call' && item.status === 'in_progress');
  if (othersOpen) return undefined;
  return output
    .filter((item) => item.type === CONTINUE_REQUEST && typeof item.id === 'string')
    .map((item) => item.id as string)
    .at(-1);
}

/**
 * The Connectors page of the chat web host that belongs to the credential's base URL. The host
 * map is the CLI's, in the guarded copy `connect-pause.ts`.
 */
export function connectorsUrlFor(baseUrl: unknown): string {
  return `${chatOriginFor(baseUrl)}/connectors`;
}

/**
 * The connectors a paused run waits on, in the workflow's shape: what the CLI and the MCP
 * server decode, with `destinations` null when there are none and the page to open beside each.
 */
export function pendingConnectionsJson(output: unknown, connectorsUrl: string): IDataObject[] {
  return pendingConnectionsOf(output).map((connection) => ({
    serverLabel: connection.serverLabel,
    host: connection.host,
    reason: connection.reason,
    destinations: connection.destinations ?? null,
    connectUrl: connectorsUrl,
  }));
}

/**
 * A connector's questions a paused run waits on, in the workflow's shape: what the CLI and the
 * MCP server publish, and the conversation to answer in beside each. Never the question, its form or
 * its link.
 */
export function pendingInputsJson(output: unknown, answerUrl: string): IDataObject[] {
  return pendingInputsOf(output).map((input) => ({
    inputRequestId: input.id,
    serverLabel: input.serverLabel,
    tool: input.tool,
    mode: input.mode,
    answerUrl,
  }));
}

function simplify(response: AgentResponse, connectorsUrl: string, answerUrl: string, v1: boolean): IDataObject {
  const { text, commentary } = responseText(response);
  const json: IDataObject = {
    // typeVersion 1 joins every assistant message, as before 7.3.0; it keeps `commentary` too,
    // which 7.3.0 shipped on v1 nodes.
    text: v1 ? [...commentary, text].filter((t) => t !== '').join('\n\n') : text,
    commentary,
    status: response.status,
    responseId: response.id,
    conversationId: response.conversation?.id ?? null,
    conversationMode: conversationModeOf(response),
    model: response.model,
    usage: response.usage ?? null,
    // The tables and charts the agent showed, as the CLI and the MCP server publish them.
    components: (response.output ?? [])
      .filter((item) => item.type === 'backbone:ui')
      .map((item) => ({
        id: item.id ?? null,
        callId: item.call_id ?? null,
        component: item.component ?? null,
        schemaVersion: item.schema_version ?? null,
        props: item.props ?? null,
      })),
  };
  if (response.status === 'incomplete') {
    json.incompleteReason = response.incomplete_details?.reason ?? null;
  }
  if (response.status === 'requires_action') {
    json.pendingInputs = pendingInputsJson(response.output, answerUrl);
    // A question outranks every other pause: only the requester's answer in chat continues
    // the run and resolves the rest, so Decide Approval would be refused. Listing nothing else
    // keeps a workflow that routes on pendingApprovals or pendingConnections from trying.
    const questionOpen = (json.pendingInputs as IDataObject[]).length > 0;
    json.pendingApprovals = questionOpen
      ? []
      : pendingApprovalItems(response).map((item) => ({
          approvalId: item.id ?? null,
          tool: item.tool ?? null,
          arguments: item.arguments ?? null,
          policyClass: item.policy_class ?? null,
          reason: item.reason ?? null,
        }));
    json.pendingConnections = questionOpen ? [] : pendingConnectionsJson(response.output, connectorsUrl);
    const continueRequest = continueRequestId(response);
    if (continueRequest) json.continueRequestId = continueRequest;
  }
  return json;
}

/**
 * n8n runs agents unattended: a turn that waits for a human or for a
 * client-side tool fails the item loudly instead of reaching the workflow as
 * empty output. With Return Paused Runs on, an approval pause or a connector
 * connect pause is returned as an item instead, for a later Decide
 * Approval or a Send Message with Previous Response ID; so is a
 * connector's question, which only the user answers, in chat. A relay
 * pause still fails.
 */
function assertNotPaused(
  ctx: IExecuteFunctions,
  response: AgentResponse,
  itemIndex: number,
  returnPausedRuns: boolean,
  connectorsUrl: string,
  answerUrl: string,
): void {
  if (response.status === 'completed' || response.status === 'incomplete') return;

  const output = response.output ?? [];
  if (response.status === 'requires_action') {
    // A question outranks every other pause: only the requester's answer in chat
    // continues the run, and it resolves the rest. The error names where, never what (D7).
    const inputs = pendingInputsOf(response.output);
    if (inputs.length > 0) {
      if (returnPausedRuns) return;
      const labels = inputLabelsPhrase(inputs);
      const needs = new Set(inputs.map((input) => input.serverLabel)).size > 1 ? 'need' : 'needs';
      throw new NodeOperationError(
        ctx.getNode(),
        `${labels} ${needs} the user's input — answer in chat: ${answerUrl}`,
        {
          itemIndex,
          description:
            `Response ${response.id} waits for the person who started it to answer a connector's question, ` +
            'which only the chat app can take, and n8n runs agents unattended. ' +
            `Open ${answerUrl} as that person and answer it; the run continues in chat. ` +
            'Turn on Return Paused Runs to handle this pause in the workflow instead of failing.',
        },
      );
    }
    // A run that paused at its limit (#1993) waits for Continue Run.
    if (continueRequestId(response)) {
      if (returnPausedRuns) return;
      throw new NodeOperationError(ctx.getNode(), 'The run paused at its limit; use Continue Run', {
        itemIndex,
        description:
          `Response ${response.id} has worked through many steps and waits to be continued or stopped. ` +
          'Turn on Return Paused Runs to get the paused run as an item, then answer it with Agent › Continue Run.',
      });
    }
    const pending = pendingApprovalItems(response);
    if (pending.length > 0) {
      if (returnPausedRuns) return;
      throw new NodeOperationError(
        ctx.getNode(),
        `Agent paused for approval: ${pending.map((a) => `${a.tool} (${a.id})`).join(', ')}`,
        {
          itemIndex,
          description:
            `Response ${response.id} is waiting for a human decision, and n8n runs agents unattended. ` +
            "Change this agent's hitlPolicy so these tools no longer require approval " +
            '(set `classes.write` to `auto` once auto-approval is available), ' +
            'or remove them from agents you call from n8n.',
        },
      );
    }
    // The connect call is in_progress like a relay call, but nobody answers it: the
    // user connects in chat and the run is continued.
    const connections = pendingConnectionsOf(response.output);
    if (connections.length > 0) {
      if (returnPausedRuns) return;
      const what = connectionsPhrase(connections);
      throw new NodeOperationError(
        ctx.getNode(),
        `Agent paused until you ${what} in ${connectorsUrl}`,
        {
          itemIndex,
          description:
            `Response ${response.id} needs a connector signed in as a person: ${what}. ` +
            `Open ${connectorsUrl} (chat.2kw.ai → Connectors) and do so, then continue the run with ` +
            `Send Message and Previous Response ID ${response.id}. ` +
            'Turn on Return Paused Runs to handle this pause in the workflow instead of failing.',
        },
      );
    }
    // Server tools that already ran precede the relay calls as completed
    // function_call items; only the in_progress ones wait for the caller. No
    // connect call is left here: the engine puts an open request in front of
    // every connector's first connect call, and those returned or threw above.
    const relays = output.filter((item) => item.type === 'function_call' && item.status === 'in_progress');
    if (relays.length > 0) {
      throw new NodeOperationError(
        ctx.getNode(),
        `Agent requested client-side tool ${relays.map((r) => r.name).join(', ')}, which n8n cannot execute`,
        {
          itemIndex,
          description: `Response ${response.id} is waiting for the caller to run these tools.`,
        },
      );
    }
  }

  throw new NodeOperationError(
    ctx.getNode(),
    `Agent run ended with unexpected status "${response.status}"`,
    { itemIndex, description: `Response ${response.id}.` },
  );
}

async function runResult(
  ctx: IExecuteFunctions,
  response: AgentResponse,
  itemIndex: number,
  options: RunOptions,
): Promise<INodeExecutionData[]> {
  // Read only for a connect pause or a question, the cases that name the chat web host.
  const namesChat =
    response.status === 'requires_action' &&
    (pendingConnectionsOf(response.output).length > 0 || pendingInputsOf(response.output).length > 0);
  const chatOrigin = chatOriginFor(namesChat ? (await ctx.getCredentials('2kwApi')).baseUrl : undefined);
  const connectorsUrl = `${chatOrigin}/connectors`;
  const answerUrl = answerUrlFor(chatOrigin, response.conversation?.id ?? null);
  assertNotPaused(ctx, response, itemIndex, options.returnPausedRuns === true, connectorsUrl, answerUrl);
  const json =
    options.simplify === false ? (response as unknown as IDataObject) : simplify(response, connectorsUrl, answerUrl, ctx.getNode().typeVersion === 1);
  return [{ json, pairedItem: itemIndex }];
}

async function sendMessage(ctx: IExecuteFunctions, itemIndex: number): Promise<INodeExecutionData[]> {
  const ref = extractResourceId(ctx.getNodeParameter('agent', itemIndex)).trim();
  const label = extractResourceId(ctx.getNodeParameter('label', itemIndex, '')).trim();
  const message = ctx.getNodeParameter('message', itemIndex) as string;
  const options = ctx.getNodeParameter('options', itemIndex, {}) as SendMessageOptions;

  const content: IDataObject[] = [{ type: 'input_text', text: message }];
  if (options.binaryProperties) {
    content.push(...(await uploadAttachments(ctx, itemIndex, options.binaryProperties)));
  }

  const body: IDataObject = {
    model: buildAgentModel(ref, label),
    input: [{ type: 'message', role: 'user', content }, ...modeItems(options.mode)],
  };
  const conversationId = options.conversationId?.trim();
  const previousResponseId = options.previousResponseId?.trim();
  if (conversationId) body.conversation = conversationId;
  if (previousResponseId) body.previous_response_id = previousResponseId;
  // Read on a turn's first request only, as the CLI and the MCP server send it.
  if (options.pauseAtLimit && !previousResponseId) body.pause_at_limit = true;

  const response = await apiRequest<AgentResponse>(ctx, 'POST', '/v1/responses', { body });
  return runResult(ctx, response, itemIndex, options);
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PAGE_SIZE = 100;
const MAX_PAGES = 50;

/**
 * The approvals listing is addressed by agent id only, while the Agent field also
 * takes a name. A name is matched exactly; the API offers only a substring search.
 */
async function resolveAgentId(ctx: IExecuteFunctions, ref: string, itemIndex: number): Promise<string> {
  if (UUID.test(ref)) return ref;
  for (let page = 0; page < MAX_PAGES; page++) {
    const data = await apiRequest<Page<{ id: string; name: string }>>(ctx, 'GET', '/v1/agents', {
      query: { search: ref, page, size: PAGE_SIZE, sort: 'id,asc' },
    });
    const content = data?.content ?? [];
    const hit = content.find((a) => a.name === ref);
    if (hit) return hit.id;
    if (data?.last !== false || content.length === 0) break;
  }
  throw new NodeOperationError(ctx.getNode(), `Agent "${ref}" not found`, { itemIndex });
}

async function pendingApprovalRows(
  ctx: IExecuteFunctions,
  agentId: string,
  responseId: string,
): Promise<ApprovalRow[]> {
  const rows: ApprovalRow[] = [];
  for (let page = 0; page < MAX_PAGES; page++) {
    const data = await apiRequest<Page<ApprovalRow>>(ctx, 'GET', '/v1/agents/{agentId}/approvals', {
      pathParams: { agentId },
      query: { status: 'pending', page, size: PAGE_SIZE },
    });
    const content = data?.content ?? [];
    rows.push(...content.filter((row) => row.responseId === responseId));
    if (data?.last !== false || content.length === 0) break;
  }
  return rows;
}

/**
 * One `backbone:approval_response` per pending approval, with the backend's field
 * names (ApprovalResponseItem). `remember` is sent only on an approval, and never for
 * a destructive call: the backend refuses both (ApprovalDecisionValidator).
 */
export function approvalResponseItems(
  rows: ApprovalRow[],
  decision: 'approve' | 'reject',
  reason: string,
  remember: boolean,
): IDataObject[] {
  return rows.map((row) => {
    const item: IDataObject = {
      type: APPROVAL_RESPONSE,
      approval_id: row.id,
      decision,
      hmac: row.hmac,
    };
    if (reason) item.reason = reason;
    if (remember && decision === 'approve' && (row.policyClass ?? '').toUpperCase() !== 'DESTRUCTIVE') {
      item.remember = 'conversation';
    }
    return item;
  });
}

/** The OpenAI-style `error.code` / `error.message` of a gateway error, wherever n8n put the body. */
export function gatewayError(error: unknown): { code?: string; message?: string } {
  const e = error as {
    context?: { data?: unknown };
    errorResponse?: { response?: { data?: unknown; body?: unknown } };
    cause?: { response?: { data?: unknown; body?: unknown } };
    response?: { data?: unknown; body?: unknown };
  } | null;
  const candidates = [
    e?.context?.data,
    e?.errorResponse?.response?.data,
    e?.errorResponse?.response?.body,
    e?.cause?.response?.data,
    e?.cause?.response?.body,
    e?.response?.data,
    e?.response?.body,
  ];
  for (const body of candidates) {
    const inner = (body as { error?: { code?: unknown; message?: unknown } } | undefined)?.error;
    if (inner && typeof inner.code === 'string') {
      return { code: inner.code, message: typeof inner.message === 'string' ? inner.message : undefined };
    }
  }
  return {};
}

/** Gateway refusals of a decision continuation, rewritten for a workflow author. */
/**
 * A decision on a response that also waits for a connector's question: only the user who
 * started the run answers it, in chat, and that answer carries the approvals too.
 */
function questionPending(ctx: IExecuteFunctions, itemIndex: number, responseId: string, detail: string): NodeOperationError {
  return new NodeOperationError(ctx.getNode(), `Response ${responseId} waits for the answer to a connector's question`, {
    itemIndex,
    description:
      'Decide Approval cannot continue it: only the user who started the run answers the question, in chat, ' +
      `and the run continues there with their decisions on the approvals.${detail}`,
  });
}

function decisionError(
  ctx: IExecuteFunctions,
  error: unknown,
  itemIndex: number,
  responseId: string,
): unknown {
  const { code, message } = gatewayError(error);
  const detail = message ? ` ${message}` : '';
  switch (code) {
    case 'invalid_approval_decision':
      return new NodeOperationError(ctx.getNode(), `2kw refused the decision on response ${responseId}`, {
        itemIndex,
        description:
          `An approval that was already decided — by the auto-approver or a conversation grant — accepts no decision.${detail}`,
      });
    case 'unknown_approval_id':
      return new NodeOperationError(ctx.getNode(), `An approval is no longer pending on response ${responseId}`, {
        itemIndex,
        description: `It was cancelled or expired, or this is not the response that raised it.${detail}`,
      });
    case 'input_pending_for_requester':
      return questionPending(ctx, itemIndex, responseId, detail);
    case 'incomplete_tool_outputs':
      // The same code refuses a continuation that leaves a connector's question open; its
      // message names the open inreq_ ids. Deciding again can never clear that.
      if (/\binreq_|\binput request/.test(message ?? '')) return questionPending(ctx, itemIndex, responseId, detail);
      return new NodeOperationError(ctx.getNode(), `Response ${responseId} has pending approvals this decision did not cover`, {
        itemIndex,
        description: `Run Decide Approval again to decide them all.${detail}`,
      });
    case 'approval_hmac_mismatch':
      return new NodeOperationError(ctx.getNode(), `An approval of response ${responseId} does not match its tool call`, {
        itemIndex,
        description: `The approval binds other arguments than the call being released.${detail}`,
      });
    default:
      return error;
  }
}

async function decideApproval(ctx: IExecuteFunctions, itemIndex: number): Promise<INodeExecutionData[]> {
  const ref = extractResourceId(ctx.getNodeParameter('agent', itemIndex)).trim();
  const label = extractResourceId(ctx.getNodeParameter('label', itemIndex, '')).trim();
  const responseId = (ctx.getNodeParameter('responseId', itemIndex) as string).trim();
  const decision = ctx.getNodeParameter('decision', itemIndex) as string;
  const reason = (ctx.getNodeParameter('reason', itemIndex, '') as string).trim();
  const remember =
    decision === 'approve' && (ctx.getNodeParameter('rememberForConversation', itemIndex, false) as boolean);
  const options = ctx.getNodeParameter('decideOptions', itemIndex, {}) as RunOptions;

  if (!responseId) {
    throw new NodeOperationError(ctx.getNode(), 'Response ID is required', { itemIndex });
  }
  if (decision !== 'approve' && decision !== 'reject') {
    throw new NodeOperationError(ctx.getNode(), `Decision must be "approve" or "reject", got "${decision}"`, {
      itemIndex,
    });
  }

  const agentId = await resolveAgentId(ctx, ref, itemIndex);
  const rows = await pendingApprovalRows(ctx, agentId, responseId);
  // Never send a continuation without decisions: it would be a new turn, not a decision.
  if (rows.length === 0) {
    throw new NodeOperationError(ctx.getNode(), `No pending approvals on response ${responseId}`, {
      itemIndex,
      description:
        'They were already decided (by a person, a conversation grant or the auto-approver), ' +
        'or the response ID is not a paused run of this agent.',
    });
  }
  const unbound = rows.find((row) => !row.id || !row.hmac);
  if (unbound) {
    throw new NodeOperationError(ctx.getNode(), `Approval ${unbound.id ?? '?'} carries no binding and cannot be decided`, {
      itemIndex,
    });
  }

  // Continue on the agent id and the run's label: the platform resolves the approved
  // calls' tools from the continuation's version.
  const body: IDataObject = {
    model: buildAgentModel(agentId, label),
    previous_response_id: responseId,
    input: [...approvalResponseItems(rows, decision, reason, remember), ...modeItems(options.mode)],
  };

  let response: AgentResponse;
  try {
    response = await apiRequest<AgentResponse>(ctx, 'POST', '/v1/responses', { body });
  } catch (error) {
    throw decisionError(ctx, error, itemIndex, responseId);
  }
  return runResult(ctx, response, itemIndex, options);
}

/**
 * Answers a run that paused at its limit (#1993): sends exactly one `backbone:continue_response`
 * on a continuation. The request id comes from the paused item: Send Message runs synchronously,
 * and the API reads back only background responses (`400 not_a_background_response`).
 */
async function continueRun(ctx: IExecuteFunctions, itemIndex: number): Promise<INodeExecutionData[]> {
  const ref = extractResourceId(ctx.getNodeParameter('agent', itemIndex)).trim();
  const label = extractResourceId(ctx.getNodeParameter('label', itemIndex, '')).trim();
  const responseId = (ctx.getNodeParameter('responseId', itemIndex) as string).trim();
  const continueRequest = (ctx.getNodeParameter('continueRequestId', itemIndex) as string).trim();
  const action = ctx.getNodeParameter('continueAction', itemIndex) as string;
  const options = ctx.getNodeParameter('continueOptions', itemIndex, {}) as RunOptions;

  if (!responseId) {
    throw new NodeOperationError(ctx.getNode(), 'Response ID is required', { itemIndex });
  }
  if (!continueRequest) {
    throw new NodeOperationError(ctx.getNode(), 'Continue Request ID is required', {
      itemIndex,
      description: 'Use the continueRequestId of the paused item.',
    });
  }
  if (action !== 'continue' && action !== 'stop') {
    throw new NodeOperationError(ctx.getNode(), `Action must be "continue" or "stop", got "${action}"`, { itemIndex });
  }

  const body: IDataObject = {
    model: buildAgentModel(ref, label),
    previous_response_id: responseId,
    input: [{ type: CONTINUE_RESPONSE, continue_request_id: continueRequest, action }],
  };
  let response: AgentResponse;
  try {
    response = await apiRequest<AgentResponse>(ctx, 'POST', '/v1/responses', { body });
  } catch (error) {
    // Anything else stays the NodeApiError apiRequest threw.
    const { code, message } = gatewayError(error);
    throw code === 'continue_already_sent'
      ? new NodeOperationError(ctx.getNode(), `Response ${responseId} was already continued or stopped`, {
          itemIndex,
          description: `A paused run takes one answer.${message ? ` ${message}` : ''}`,
        })
      : error;
  }
  return runResult(ctx, response, itemIndex, options);
}

export async function executeAgent(
  this: IExecuteFunctions,
  itemIndex: number,
  operation: string,
): Promise<INodeExecutionData[]> {
  if (operation === 'sendMessage') return sendMessage(this, itemIndex);
  if (operation === 'decideApproval') return decideApproval(this, itemIndex);
  if (operation === 'continueRun') return continueRun(this, itemIndex);
  throw new NodeOperationError(this.getNode(), `Unknown agent operation: ${operation}`, {
    itemIndex,
  });
}
