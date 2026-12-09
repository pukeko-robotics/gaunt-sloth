/**
 * GS2-76 — an A2A client `Transport` that calls an `A2ARequestHandler` in the same
 * process: no network, no HTTP, no port.
 *
 * ## Why the hand-off is A2A-shaped
 *
 * GS2-76 decision 3 (Andrew, 2026-12-09): the parent-to-subagent exchange uses A2A message, part,
 * task and artifact shapes from the start, over an in-process transport. The SDK client takes a
 * pluggable `Transport` and ships JSON-RPC, REST and gRPC ones, so an in-process one is a small
 * addition rather than a fork. One client contract then serves external A2A agents (over HTTP,
 * `A2AClientWrapper` built from a url), internal subagents (this transport, GS2-25's
 * `gth_subagent`) and, later, peer sessions (GS2-123). Every value that crosses here is the SDK's
 * own type: `SendMessageRequest` in, `Message | Task` or a stream of `StreamResponse` out.
 *
 * ## What it does on the way through
 *
 * - **Isolation.** Each request and each result is `structuredClone`d, so neither side holds a
 *   reference into the other's state. A network transport gets this for free from serialisation;
 *   without it a subagent mutating a task object would mutate the parent's copy.
 * - **Server call context.** Every call carries a fresh `ServerCallContext` naming
 *   `A2A_PROTOCOL_VERSION` and one unauthenticated user shared by every call. Both are set so the
 *   context says what the call is rather than leaving the handler to default it; over
 *   `DefaultRequestHandler` with `InMemoryTaskStore` neither changes behaviour, because the
 *   requested version only feeds push notifications (refused here) and a context with no user is
 *   scoped the same way on every call.
 * - **Errors.** Whatever the handler throws reaches the caller unchanged. The SDK's error classes
 *   brand their `instanceof`, so a `TaskNotFoundError` thrown by the server bundle matches the one a
 *   caller imports from `@a2a-js/sdk/errors`, exactly as it would after a network transport mapped
 *   it back.
 * - **A throwing executor does not throw here.** `DefaultRequestHandler` catches an executor's
 *   rejection and publishes a FAILED task carrying "Agent execution error: …", which is what a
 *   remote client receives over the network too. This transport keeps that parity rather than
 *   turning FAILED into an exception, so a caller handles a failed subagent the way it handles a
 *   failed external agent.
 * - **Abort.** `options.signal` is honoured before a call and between stream events. Stopping a
 *   running task is `cancelTask`, as on the wire.
 *
 * ## Unsupported in-process, and why
 *
 * - **Push-notification configs (all four methods).** Push notifications are the server calling
 *   the client back at a webhook URL. In one process there is no URL to call and nothing to wait
 *   for: a caller already holds the stream or can `getTask`. They reject with the SDK's
 *   `PushNotificationNotSupportedError`.
 * - **The authenticated extended card.** It exists to show an authenticated caller more than the
 *   public card; in-process there is no authentication boundary, and the parent already holds the
 *   card it built the client from. It rejects with `UnsupportedOperationError`.
 *
 * `listTasks` and `resubscribeTask` are passed through to the handler.
 *
 * @experimental A2A support is experimental and may change.
 * @module
 */
import { A2A_PROTOCOL_VERSION } from '@a2a-js/sdk';
import type {
  AgentCard,
  CancelTaskRequest,
  DeleteTaskPushNotificationConfigRequest,
  GetExtendedAgentCardRequest,
  GetTaskPushNotificationConfigRequest,
  GetTaskRequest,
  ListTaskPushNotificationConfigsRequest,
  ListTaskPushNotificationConfigsResponse,
  ListTasksRequest,
  ListTasksResponse,
  SendMessageRequest,
  SendMessageResult,
  StreamResponse,
  SubscribeToTaskRequest,
  Task,
  TaskPushNotificationConfig,
} from '@a2a-js/sdk';
import type { RequestOptions, Transport } from '@a2a-js/sdk/client';
import { PushNotificationNotSupportedError, UnsupportedOperationError } from '@a2a-js/sdk/errors';
import { ServerCallContext, UnauthenticatedUser, type A2ARequestHandler } from '@a2a-js/sdk/server';

/**
 * The `protocolBinding` an in-process `AgentInterface` entry names. A2A 1.0 leaves the
 * binding an open string ("JSONRPC", "GRPC" and "HTTP+JSON" are the core ones), so a binding that
 * exists only inside one gaunt-sloth process gets a name no network client will try to dial.
 */
export const IN_PROCESS_PROTOCOL_BINDING = 'GTH_IN_PROCESS';

/** The URL scheme of an in-process interface entry: `gth-in-process://<agent name>`. */
export const IN_PROCESS_URL_SCHEME = 'gth-in-process:';

/**
 * A2A client transport over an in-process `A2ARequestHandler` — for example the SDK's
 * `DefaultRequestHandler` over an `AgentExecutor`. See the module docs for the design.
 * @experimental
 */
export class InProcessTransport implements Transport {
  private readonly user = new UnauthenticatedUser();

  constructor(private readonly handler: A2ARequestHandler) {}

  get protocolName(): string {
    return IN_PROCESS_PROTOCOL_BINDING;
  }

  get protocolVersion(): string {
    return A2A_PROTOCOL_VERSION;
  }

  async getExtendedAgentCard(
    _params: GetExtendedAgentCardRequest,
    _options?: RequestOptions
  ): Promise<AgentCard> {
    throw new UnsupportedOperationError(
      'The authenticated extended agent card is not supported in-process: there is no ' +
        'authentication boundary, and the caller already holds the card.'
    );
  }

  async sendMessage(
    params: SendMessageRequest,
    options?: RequestOptions
  ): Promise<SendMessageResult> {
    options?.signal?.throwIfAborted();
    const result = await this.handler.sendMessage(structuredClone(params), this.context());
    return structuredClone(result);
  }

  async *sendMessageStream(
    params: SendMessageRequest,
    options?: RequestOptions
  ): AsyncGenerator<StreamResponse, void, undefined> {
    options?.signal?.throwIfAborted();
    for await (const event of this.handler.sendMessageStream(
      structuredClone(params),
      this.context()
    )) {
      options?.signal?.throwIfAborted();
      yield structuredClone(event);
    }
  }

  async createTaskPushNotificationConfig(
    _params: TaskPushNotificationConfig,
    _options?: RequestOptions
  ): Promise<TaskPushNotificationConfig> {
    throw pushNotificationsUnsupported();
  }

  async getTaskPushNotificationConfig(
    _params: GetTaskPushNotificationConfigRequest,
    _options?: RequestOptions
  ): Promise<TaskPushNotificationConfig> {
    throw pushNotificationsUnsupported();
  }

  async listTaskPushNotificationConfig(
    _params: ListTaskPushNotificationConfigsRequest,
    _options?: RequestOptions
  ): Promise<ListTaskPushNotificationConfigsResponse> {
    throw pushNotificationsUnsupported();
  }

  async deleteTaskPushNotificationConfig(
    _params: DeleteTaskPushNotificationConfigRequest,
    _options?: RequestOptions
  ): Promise<void> {
    throw pushNotificationsUnsupported();
  }

  async getTask(params: GetTaskRequest, options?: RequestOptions): Promise<Task> {
    options?.signal?.throwIfAborted();
    return structuredClone(await this.handler.getTask(structuredClone(params), this.context()));
  }

  async cancelTask(params: CancelTaskRequest, options?: RequestOptions): Promise<Task> {
    options?.signal?.throwIfAborted();
    return structuredClone(await this.handler.cancelTask(structuredClone(params), this.context()));
  }

  async listTasks(params: ListTasksRequest, options?: RequestOptions): Promise<ListTasksResponse> {
    options?.signal?.throwIfAborted();
    return structuredClone(await this.handler.listTasks(structuredClone(params), this.context()));
  }

  async *resubscribeTask(
    params: SubscribeToTaskRequest,
    options?: RequestOptions
  ): AsyncGenerator<StreamResponse, void, undefined> {
    options?.signal?.throwIfAborted();
    for await (const event of this.handler.resubscribe(structuredClone(params), this.context())) {
      options?.signal?.throwIfAborted();
      yield structuredClone(event);
    }
  }

  /** A fresh per-call server context; see "Server call context" in the module docs. */
  private context(): ServerCallContext {
    return new ServerCallContext({ requestedVersion: A2A_PROTOCOL_VERSION, user: this.user });
  }
}

function pushNotificationsUnsupported() {
  return new PushNotificationNotSupportedError(
    'Push notifications are not supported in-process: there is no webhook to call back, and ' +
      'the caller already holds the stream or can poll the task.'
  );
}
