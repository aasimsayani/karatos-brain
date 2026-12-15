/**
 * Slack agent tasks: when someone @mentions one of the business's agent bots
 * in Slack, the instance queues a task for that agent, and the agent claims
 * it under a lease, replies in the same thread with its own bot token, and
 * completes it.
 *
 * Each agent has its own queue and sees only its own tasks. A task is keyed
 * by the agent and the Slack message (channel and ts), so one message that
 * arrives twice (as an app_mention and as a message event) is one task.
 * Event ids are recorded the first time they are seen, so a Slack retry is
 * dropped. Every received, ignored, queued, claimed, completed and posted
 * event is in an append-only audit log that carries ids and reasons, never
 * message text or secrets.
 */

/** The agent slots an instance can wake from Slack. Each has its own app, signing secret, bot token and API key. */
export const SLACK_AGENTS = ["karatos", "ops", "gpt", "grok"] as const;
export type SlackAgent = (typeof SLACK_AGENTS)[number];

export const SLACK_AGENT_TASK_STATUSES = ["pending", "claimed", "completed"] as const;
export type SlackAgentTaskStatus = (typeof SLACK_AGENT_TASK_STATUSES)[number];

export const SLACK_LISTENER_ACTIONS = ["received", "ignored", "queued", "claimed", "completed", "posted"] as const;
export type SlackListenerAction = (typeof SLACK_LISTENER_ACTIONS)[number];

/** The most message text a task keeps: Slack's own limit for one message. */
export const SLACK_TASK_MAX_TEXT = 40_000;

export interface SlackAgentTask {
  id: string;
  organizationId: string;
  agent: SlackAgent;
  /** The Slack app the event came to. */
  appId: string;
  eventId: string;
  eventType: "app_mention" | "message";
  channel: string;
  /** The thread to reply in: the message's thread_ts, or its own ts when it isn't in a thread. */
  threadTs: string;
  /** The message's own ts. */
  messageTs: string;
  text: string;
  /** The Slack user id of the person who wrote it. Never a bot. */
  author: string;
  /** True only when the author is one of the founders. Bot posts never count. */
  isFounderApproval: boolean;
  status: SlackAgentTaskStatus;
  createdAt: string;
  /** When it was last claimed. */
  claimedAt: string | null;
  /** The current claim's lease; a claimed task whose lease ran out can be claimed again. */
  leaseId: string | null;
  leaseExpiresAt: string | null;
  attempts: number;
  completedAt: string | null;
  /** The ts of the agent's reply, when it said. */
  replyTs: string | null;
}

export interface SlackLease {
  leaseId: string;
  claimedAt: string;
  expiresAt: string;
}

export interface SlackEventReceipt {
  organizationId: string;
  appId: string;
  eventId: string;
  at: string;
}

export interface SlackListenerAuditEntry {
  organizationId: string;
  at: string;
  action: SlackListenerAction;
  agent: SlackAgent | null;
  eventId: string | null;
  taskId: string | null;
  /** Why an event was ignored, or a short note. Never message text. */
  reason: string | null;
}

/** Where Slack agent tasks, seen event ids and the listener's audit log are kept. */
export interface SlackAgentStore {
  /**
   * Records an event id for an app and, the first time only, saves the task
   * it brought, in one step: either both are kept or neither, so an event is
   * never marked seen without its task. The task is null in the answer when
   * the event was seen before, none was given, or the agent already has a
   * task for that message.
   */
  recordSlackEvent(receipt: SlackEventReceipt, task: SlackAgentTask | null): Promise<{ firstSeen: boolean; task: SlackAgentTask | null }>;
  /** One of the agent's tasks; null when it doesn't exist or is another agent's. */
  getSlackTask(organizationId: string, agent: SlackAgent, id: string): Promise<SlackAgentTask | null>;
  /**
   * The agent's tasks, oldest first. "pending" includes claimed tasks whose
   * lease ran out by `now`, since they can be claimed again; "claimed" only
   * those still held.
   */
  listSlackTasks(organizationId: string, agent: SlackAgent, status: SlackAgentTaskStatus, now: string, limit: number): Promise<SlackAgentTask[]>;
  /**
   * Claims the agent's oldest claimable task, or the one named, under a new
   * lease: pending, or claimed with its lease run out by lease.claimedAt.
   * Null when there is none.
   */
  claimSlackTask(organizationId: string, agent: SlackAgent, id: string | null, lease: SlackLease): Promise<SlackAgentTask | null>;
  /** Completes a claimed task whose current lease is leaseId. Null when that doesn't hold. */
  completeSlackTask(organizationId: string, agent: SlackAgent, id: string, leaseId: string, at: string, replyTs: string | null): Promise<SlackAgentTask | null>;
  appendSlackAudit(entry: SlackListenerAuditEntry): Promise<void>;
}

/** Whether a claimed task's lease has run out at `now`. */
export function slackLeaseExpired(task: SlackAgentTask, now: string): boolean {
  return task.status === "claimed" && task.leaseExpiresAt !== null && Date.parse(task.leaseExpiresAt) <= Date.parse(now);
}

/** A task as the agent API shows it: the lease id only goes to the agent in its claim's answer. */
export type SlackAgentTaskView = Omit<SlackAgentTask, "leaseId">;

export function slackTaskView(task: SlackAgentTask): SlackAgentTaskView {
  const { leaseId: _hidden, ...view } = task;
  return view;
}

/** In-process SlackAgentStore for tests and local experiments. Records are copied in and out, as a database would. */
export class InMemorySlackAgentStore implements SlackAgentStore {
  readonly events = new Map<string, string>();
  readonly tasks = new Map<string, SlackAgentTask>();
  readonly audit: SlackListenerAuditEntry[] = [];

  async recordSlackEvent(receipt: SlackEventReceipt, task: SlackAgentTask | null): Promise<{ firstSeen: boolean; task: SlackAgentTask | null }> {
    const key = `${receipt.organizationId}:${receipt.appId}:${receipt.eventId}`;
    if (this.events.has(key)) return { firstSeen: false, task: null };
    this.events.set(key, receipt.at);
    if (!task) return { firstSeen: true, task: null };
    const same = [...this.tasks.values()].some(
      (t) => t.organizationId === task.organizationId && t.agent === task.agent && t.channel === task.channel && t.messageTs === task.messageTs,
    );
    if (same) return { firstSeen: true, task: null };
    this.tasks.set(`${task.organizationId}:${task.id}`, structuredClone(task));
    return { firstSeen: true, task: structuredClone(task) };
  }

  async getSlackTask(organizationId: string, agent: SlackAgent, id: string): Promise<SlackAgentTask | null> {
    const found = this.tasks.get(`${organizationId}:${id}`);
    return found && found.agent === agent ? structuredClone(found) : null;
  }

  private claimable(t: SlackAgentTask, now: string): boolean {
    return t.status === "pending" || slackLeaseExpired(t, now);
  }

  private mine(organizationId: string, agent: SlackAgent): SlackAgentTask[] {
    return [...this.tasks.values()]
      .filter((t) => t.organizationId === organizationId && t.agent === agent)
      .sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt) || (a.id < b.id ? -1 : 1));
  }

  async listSlackTasks(organizationId: string, agent: SlackAgent, status: SlackAgentTaskStatus, now: string, limit: number): Promise<SlackAgentTask[]> {
    return this.mine(organizationId, agent)
      .filter((t) => (status === "pending" ? this.claimable(t, now) : status === "claimed" ? t.status === "claimed" && !slackLeaseExpired(t, now) : t.status === status))
      .slice(0, Math.max(0, limit))
      .map((t) => structuredClone(t));
  }

  async claimSlackTask(organizationId: string, agent: SlackAgent, id: string | null, lease: SlackLease): Promise<SlackAgentTask | null> {
    const found = this.mine(organizationId, agent).find((t) => (id === null || t.id === id) && this.claimable(t, lease.claimedAt));
    if (!found) return null;
    const next: SlackAgentTask = { ...found, status: "claimed", claimedAt: lease.claimedAt, leaseId: lease.leaseId, leaseExpiresAt: lease.expiresAt, attempts: found.attempts + 1 };
    this.tasks.set(`${organizationId}:${found.id}`, next);
    return structuredClone(next);
  }

  async completeSlackTask(organizationId: string, agent: SlackAgent, id: string, leaseId: string, at: string, replyTs: string | null): Promise<SlackAgentTask | null> {
    const found = this.tasks.get(`${organizationId}:${id}`);
    if (!found || found.agent !== agent || found.status !== "claimed" || found.leaseId !== leaseId) return null;
    const next: SlackAgentTask = { ...found, status: "completed", completedAt: at, replyTs: replyTs ?? found.replyTs };
    this.tasks.set(`${organizationId}:${id}`, next);
    return structuredClone(next);
  }

  async appendSlackAudit(entry: SlackListenerAuditEntry): Promise<void> {
    this.audit.push(structuredClone(entry));
  }
}
