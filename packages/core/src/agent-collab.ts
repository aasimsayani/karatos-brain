import type { SlackAgent } from "./slack-agents.js";

/**
 * Agent collaboration: what happens after a person @mentions an agent in
 * Slack, kept in Postgres so a restart loses nothing.
 *
 * A mention starts a conversation, tied to its Slack thread, with one lead
 * step for the agent that was mentioned. The lead answers, and may hand
 * specialist work to other agents: each handoff is a specialist step in the
 * same conversation. When every specialist has answered (or is reported
 * blocked), a synthesis step goes back to the lead, who sums up. Then the
 * conversation is complete.
 *
 * Steps are claimed under a lease, like Slack agent tasks: a run that dies
 * mid-step leaves the lease to run out, and the step is claimed again. Each
 * step keeps the model's output and the ts of its Slack reply as soon as it
 * has them, so a step picked up again never asks the model twice or posts
 * twice. Ids are derived from the conversation (conv_<task>.lead,
 * conv_<task>.grok, conv_<task>.synthesis), so a repeated write is a no-op.
 *
 * The agents keep talking past the first answer, in rounds. Within a round
 * a specialist may ask one or two other agents for help (a peer ask, one
 * level deep: the agent asked never asks on). When the round's work is in,
 * the lead sums up, and may open another round with follow-up tasks, up to
 * a set number of rounds. Round 1's ids are as above; a later round's carry
 * its number (conv_<task>.r2.grok, conv_<task>.r2.synthesis), and a peer ask
 * hangs off its asker (conv_<task>.grok.ask.ops).
 *
 * Loops are bounded by construction: nobody hands work to themself or to the
 * lead, an agent is asked at most once a round, peer asks go one level deep,
 * rounds are capped, the whole conversation has a step budget, and agents'
 * replies in a thread never wake anyone through Slack.
 */

export const COLLAB_STEP_KINDS = ["lead", "specialist", "synthesis"] as const;
export type CollabStepKind = (typeof COLLAB_STEP_KINDS)[number];

export const COLLAB_STEP_STATUSES = ["pending", "claimed", "completed", "blocked"] as const;
export type CollabStepStatus = (typeof COLLAB_STEP_STATUSES)[number];

export const COLLAB_CONVERSATION_STATUSES = ["working", "waiting", "completed", "blocked"] as const;
export type CollabConversationStatus = (typeof COLLAB_CONVERSATION_STATUSES)[number];

export const COLLAB_AUDIT_ACTIONS = ["started", "refused", "claimed", "answered", "posted", "handed_off", "approval_requested", "completed", "blocked", "finished"] as const;
export type CollabAuditAction = (typeof COLLAB_AUDIT_ACTIONS)[number];

/** What one agent said in one step. */
export interface CollabOutput {
  /** The text the agent posts in the thread. */
  reply: string;
  /** Specialist work the agent hands to other agents. Only a lead step's handoffs are kept. */
  delegate: { agent: SlackAgent; request: string }[];
  /** A consequential action the agent wants a founder to approve. It is only ever requested, never done. */
  approval: { scope: string; summary: string; reason: string } | null;
  /**
   * The lead's judgement, on a lead answer or a summary: true only when what was asked is actually finished. Anything
   * else (false, or left out by the model) means the work is still open, and KaratOS reports it so.
   */
  done?: boolean;
  /** When not done: what is still open, who owns the next step and what it waits on. */
  open?: string | null;
}

export interface CollabConversation {
  id: string;
  organizationId: string;
  channel: string;
  threadTs: string;
  /** The agent that was mentioned and leads. */
  leadAgent: SlackAgent;
  /** The Slack agent task the mention became. */
  rootTaskId: string;
  /** The person's message. */
  request: string;
  /** The Slack user id of the person who asked. */
  requestedBy: string;
  isFounderRequest: boolean;
  status: CollabConversationStatus;
  createdAt: string;
  updatedAt: string;
  completedAt: string | null;
}

export interface CollabStep {
  id: string;
  organizationId: string;
  conversationId: string;
  agent: SlackAgent;
  kind: CollabStepKind;
  parentStepId: string | null;
  /** Who asked for this step: a Slack user id for the lead, the lead agent's name for the rest. */
  requestedBy: string;
  request: string;
  status: CollabStepStatus;
  createdAt: string;
  claimedAt: string | null;
  leaseId: string | null;
  leaseExpiresAt: string | null;
  attempts: number;
  output: CollabOutput | null;
  approvalId: string | null;
  replyTs: string | null;
  completedAt: string | null;
  blockedReason: string | null;
}

export interface CollabLease {
  leaseId: string;
  claimedAt: string;
  expiresAt: string;
}

export interface CollabAuditEntry {
  organizationId: string;
  at: string;
  action: CollabAuditAction;
  conversationId: string;
  stepId: string | null;
  agent: SlackAgent | null;
  /** A short note or reason. Never message text or secrets. */
  reason: string | null;
}

/** Where conversations, their steps and the collaboration audit log are kept. Each write is one statement and safe to repeat. */
export interface CollabStore {
  /** Saves a conversation and its lead step, the first time only. Answers what is saved, and whether this call created it. */
  startConversation(conversation: CollabConversation, lead: CollabStep): Promise<{ conversation: CollabConversation; created: boolean }>;
  getConversation(organizationId: string, id: string): Promise<CollabConversation | null>;
  /** Most recent first. */
  listConversations(organizationId: string, filter: { status?: CollabConversationStatus }, limit: number): Promise<CollabConversation[]>;
  /** Conversations not yet completed or blocked. */
  unfinishedConversations(organizationId: string, limit: number): Promise<CollabConversation[]>;
  /** A conversation's steps, oldest first. */
  listSteps(organizationId: string, conversationId: string): Promise<CollabStep[]>;
  /** Adds steps; one whose id is already saved is left as it is. */
  insertSteps(steps: readonly CollabStep[]): Promise<void>;
  /** Claims the oldest claimable step (pending, or claimed with its lease run out) of one of these agents. */
  claimStep(organizationId: string, agents: readonly SlackAgent[], lease: CollabLease): Promise<CollabStep | null>;
  /** Extends a held lease to expiresAt. Null when leaseId no longer holds the step. */
  renewStep(organizationId: string, stepId: string, leaseId: string, expiresAt: string): Promise<CollabStep | null>;
  /** How many conversations were started at or after `since`: the runtime's hourly cap. */
  /** Conversations started since `since`; with requestedBy, only those one of these Slack users asked for. */
  countConversationsSince(organizationId: string, since: string, requestedBy?: readonly string[]): Promise<number>;
  /** Keeps the model's output on a step whose lease is still leaseId. Null when the lease isn't held. */
  saveOutput(organizationId: string, stepId: string, leaseId: string, output: CollabOutput): Promise<CollabStep | null>;
  saveApproval(organizationId: string, stepId: string, leaseId: string, approvalId: string): Promise<CollabStep | null>;
  saveReply(organizationId: string, stepId: string, leaseId: string, replyTs: string): Promise<CollabStep | null>;
  /** Ends a step held under leaseId, or with leaseId null one nobody holds (pending, or its lease ran out by `at`). Null when that doesn't hold. */
  finishStep(organizationId: string, stepId: string, leaseId: string | null, end: { status: "completed" | "blocked"; at: string; reason: string | null }): Promise<CollabStep | null>;
  /** Moves a conversation to a status. Answers true only when it changed, so a final status is announced once. */
  setConversationStatus(organizationId: string, id: string, status: CollabConversationStatus, at: string): Promise<boolean>;
  appendCollabAudit(entry: CollabAuditEntry): Promise<void>;
}

export const collabConversationId = (rootTaskId: string) => `conv_${rootTaskId}`;
export const collabStepId = (conversationId: string, part: string) => `${conversationId}.${part}`;
/** A step's id in a round: round 1 keeps the plain ids, later rounds carry their number. */
export const collabRoundStepId = (conversationId: string, round: number, part: string) => collabStepId(conversationId, round <= 1 ? part : `r${round}.${part}`);
/** The id of a peer ask: the agent a specialist asked for help, hung off the asker's step. */
export const collabAskStepId = (askerStepId: string, agent: SlackAgent) => `${askerStepId}.ask.${agent}`;

/** Which round of its conversation a step belongs to (1 for the lead and the first round). */
export function collabStepRound(step: Pick<CollabStep, "id" | "conversationId">): number {
  const rest = step.id.startsWith(`${step.conversationId}.`) ? step.id.slice(step.conversationId.length + 1) : "";
  const m = /^r(\d{1,2})\./.exec(rest);
  return m ? Number(m[1]) : 1;
}

/** True for a peer ask: a step one specialist opened for another. */
export const collabIsAsk = (step: Pick<CollabStep, "id">) => step.id.includes(".ask.");

const KIND_ORDER: Record<CollabStepKind, number> = { lead: 0, specialist: 1, synthesis: 2 };
/** Steps in the order they happen: by creation, then by round, then lead, specialists (asks after their asker), summary. */
export const collabStepOrder = (a: CollabStep, b: CollabStep) =>
  Date.parse(a.createdAt) - Date.parse(b.createdAt) || collabStepRound(a) - collabStepRound(b) || KIND_ORDER[a.kind] - KIND_ORDER[b.kind] || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

export function collabLeaseExpired(step: CollabStep, now: string): boolean {
  return step.status === "claimed" && step.leaseExpiresAt !== null && Date.parse(step.leaseExpiresAt) <= Date.parse(now);
}



export const collabStepFinished = (step: CollabStep) => step.status === "completed" || step.status === "blocked";

/** A step as the API shows it: the lease id stays with the runtime. */
export type CollabStepView = Omit<CollabStep, "leaseId">;
export function collabStepView(step: CollabStep): CollabStepView {
  const { leaseId: _hidden, ...view } = step;
  return view;
}

/** In-process CollabStore for tests and local runs. Records are copied in and out, as a database would. */
export class InMemoryCollabStore implements CollabStore {
  readonly conversations = new Map<string, CollabConversation>();
  readonly steps = new Map<string, CollabStep>();
  readonly audit: CollabAuditEntry[] = [];

  private key(org: string, id: string) {
    return `${org}:${id}`;
  }

  async startConversation(conversation: CollabConversation, lead: CollabStep) {
    const k = this.key(conversation.organizationId, conversation.id);
    const found = this.conversations.get(k);
    if (found) return { conversation: structuredClone(found), created: false };
    this.conversations.set(k, structuredClone(conversation));
    this.steps.set(this.key(lead.organizationId, lead.id), structuredClone(lead));
    return { conversation: structuredClone(conversation), created: true };
  }

  async getConversation(org: string, id: string) {
    const found = this.conversations.get(this.key(org, id));
    return found ? structuredClone(found) : null;
  }

  async listConversations(org: string, filter: { status?: CollabConversationStatus }, limit: number) {
    return [...this.conversations.values()]
      .filter((c) => c.organizationId === org && (!filter.status || c.status === filter.status))
      .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))
      .slice(0, limit)
      .map((c) => structuredClone(c));
  }

  async unfinishedConversations(org: string, limit: number) {
    return [...this.conversations.values()]
      .filter((c) => c.organizationId === org && (c.status === "working" || c.status === "waiting"))
      .sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt))
      .slice(0, limit)
      .map((c) => structuredClone(c));
  }

  async listSteps(org: string, conversationId: string) {
    return [...this.steps.values()]
      .filter((s) => s.organizationId === org && s.conversationId === conversationId)
      .sort(collabStepOrder)
      .map((s) => structuredClone(s));
  }

  async insertSteps(steps: readonly CollabStep[]) {
    for (const s of steps) {
      const k = this.key(s.organizationId, s.id);
      if (!this.steps.has(k)) this.steps.set(k, structuredClone(s));
    }
  }

  async claimStep(org: string, agents: readonly SlackAgent[], lease: CollabLease) {
    const found = [...this.steps.values()]
      .filter((s) => s.organizationId === org && agents.includes(s.agent) && (s.status === "pending" || collabLeaseExpired(s, lease.claimedAt)))
      .sort(collabStepOrder)[0];
    if (!found) return null;
    const next: CollabStep = { ...found, status: "claimed", claimedAt: lease.claimedAt, leaseId: lease.leaseId, leaseExpiresAt: lease.expiresAt, attempts: found.attempts + 1 };
    this.steps.set(this.key(org, found.id), next);
    return structuredClone(next);
  }

  private held(org: string, stepId: string, leaseId: string, change: (s: CollabStep) => CollabStep): CollabStep | null {
    const found = this.steps.get(this.key(org, stepId));
    if (!found || found.status !== "claimed" || found.leaseId !== leaseId) return null;
    const next = change(found);
    this.steps.set(this.key(org, stepId), next);
    return structuredClone(next);
  }

  async renewStep(org: string, stepId: string, leaseId: string, expiresAt: string) {
    return this.held(org, stepId, leaseId, (s) => ({ ...s, leaseExpiresAt: expiresAt }));
  }

  async countConversationsSince(org: string, since: string, requestedBy?: readonly string[]) {
    return [...this.conversations.values()].filter((c) => c.organizationId === org && Date.parse(c.createdAt) >= Date.parse(since) && (!requestedBy || requestedBy.includes(c.requestedBy))).length;
  }

  async saveOutput(org: string, stepId: string, leaseId: string, output: CollabOutput) {
    return this.held(org, stepId, leaseId, (s) => ({ ...s, output: s.output ?? structuredClone(output) }));
  }

  async saveApproval(org: string, stepId: string, leaseId: string, approvalId: string) {
    return this.held(org, stepId, leaseId, (s) => ({ ...s, approvalId: s.approvalId ?? approvalId }));
  }

  async saveReply(org: string, stepId: string, leaseId: string, replyTs: string) {
    return this.held(org, stepId, leaseId, (s) => ({ ...s, replyTs: s.replyTs ?? replyTs }));
  }

  async finishStep(org: string, stepId: string, leaseId: string | null, end: { status: "completed" | "blocked"; at: string; reason: string | null }) {
    const found = this.steps.get(this.key(org, stepId));
    if (!found) return null;
    const ok = leaseId === null ? found.status === "pending" || collabLeaseExpired(found, end.at) : found.status === "claimed" && found.leaseId === leaseId;
    if (!ok) return null;
    const next: CollabStep = { ...found, status: end.status, completedAt: end.at, blockedReason: end.status === "blocked" ? end.reason : null };
    this.steps.set(this.key(org, stepId), next);
    return structuredClone(next);
  }

  async setConversationStatus(org: string, id: string, status: CollabConversationStatus, at: string) {
    const k = this.key(org, id);
    const found = this.conversations.get(k);
    if (!found || found.status === status || found.status === "completed" || found.status === "blocked") return false;
    const done = status === "completed" || status === "blocked";
    this.conversations.set(k, { ...found, status, updatedAt: at, completedAt: done ? at : found.completedAt });
    return true;
  }

  async appendCollabAudit(entry: CollabAuditEntry) {
    this.audit.push(structuredClone(entry));
  }
}
