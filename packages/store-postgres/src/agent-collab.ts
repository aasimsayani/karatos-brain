import type {
  CollabAuditEntry,
  CollabConversation,
  CollabConversationStatus,
  CollabLease,
  CollabOutput,
  CollabStep,
  CollabStore,
  SlackAgent,
} from "@karatos/core";
import type { SqlClient } from "./client.js";
import { collabStepOrder } from "@karatos/core";

type Time = Date | string;

interface ConversationRow {
  organization_id: string;
  id: string;
  channel: string;
  thread_ts: string;
  lead_agent: SlackAgent;
  root_task_id: string;
  request: string;
  requested_by: string;
  is_founder_request: boolean;
  status: CollabConversationStatus;
  created_at: Time;
  updated_at: Time;
  completed_at: Time | null;
}

interface StepRow {
  organization_id: string;
  id: string;
  conversation_id: string;
  agent: SlackAgent;
  kind: CollabStep["kind"];
  parent_step_id: string | null;
  requested_by: string;
  request: string;
  status: CollabStep["status"];
  created_at: Time;
  claimed_at: Time | null;
  lease_id: string | null;
  lease_expires_at: Time | null;
  attempts: number;
  output: CollabOutput | string | null;
  approval_id: string | null;
  reply_ts: string | null;
  completed_at: Time | null;
  blocked_reason: string | null;
}

const iso = (value: Time) => (value instanceof Date ? value.toISOString() : new Date(value).toISOString());
const isoOrNull = (value: Time | null) => (value === null ? null : iso(value));

function toConversation(r: ConversationRow): CollabConversation {
  return {
    id: r.id,
    organizationId: r.organization_id,
    channel: r.channel,
    threadTs: r.thread_ts,
    leadAgent: r.lead_agent,
    rootTaskId: r.root_task_id,
    request: r.request,
    requestedBy: r.requested_by,
    isFounderRequest: r.is_founder_request,
    status: r.status,
    createdAt: iso(r.created_at),
    updatedAt: iso(r.updated_at),
    completedAt: isoOrNull(r.completed_at),
  };
}

function toStep(r: StepRow): CollabStep {
  return {
    id: r.id,
    organizationId: r.organization_id,
    conversationId: r.conversation_id,
    agent: r.agent,
    kind: r.kind,
    parentStepId: r.parent_step_id,
    requestedBy: r.requested_by,
    request: r.request,
    status: r.status,
    createdAt: iso(r.created_at),
    claimedAt: isoOrNull(r.claimed_at),
    leaseId: r.lease_id,
    leaseExpiresAt: isoOrNull(r.lease_expires_at),
    attempts: Number(r.attempts),
    output: typeof r.output === "string" ? (JSON.parse(r.output) as CollabOutput) : r.output,
    approvalId: r.approval_id,
    replyTs: r.reply_ts,
    completedAt: isoOrNull(r.completed_at),
    blockedReason: r.blocked_reason,
  };
}

const STEP_COLUMNS =
  "organization_id, id, conversation_id, agent, kind, parent_step_id, requested_by, request, status, created_at, claimed_at, lease_id, lease_expires_at, attempts, output, approval_id, reply_ts, completed_at, blocked_reason";
const stepValues = (s: CollabStep) => [
  s.organizationId,
  s.id,
  s.conversationId,
  s.agent,
  s.kind,
  s.parentStepId,
  s.requestedBy,
  s.request,
  s.status,
  s.createdAt,
  s.claimedAt,
  s.leaseId,
  s.leaseExpiresAt,
  s.attempts,
  s.output === null ? null : JSON.stringify(s.output),
  s.approvalId,
  s.replyTs,
  s.completedAt,
  s.blockedReason,
];
const placeholders = (offset: number) =>
  `($${offset + 1}, $${offset + 2}, $${offset + 3}, $${offset + 4}, $${offset + 5}, $${offset + 6}, $${offset + 7}, $${offset + 8}, $${offset + 9}, $${offset + 10}::timestamptz, $${offset + 11}::timestamptz, $${offset + 12}, $${offset + 13}::timestamptz, $${offset + 14}, $${offset + 15}::jsonb, $${offset + 16}, $${offset + 17}, $${offset + 18}::timestamptz, $${offset + 19})`;

const KIND_ORDER = "case kind when 'lead' then 0 when 'specialist' then 1 else 2 end";

/** A step nobody holds at $n: pending, or claimed with its lease run out. */
const unheld = (at: string) => `(status = 'pending' or (status = 'claimed' and lease_expires_at <= ${at}::timestamptz))`;

/** CollabStore over agent_conversations, agent_steps and agent_collab_audit. Each change is a single statement. */
export class PostgresCollabStore implements CollabStore {
  constructor(private readonly db: SqlClient) {}

  async startConversation(c: CollabConversation, lead: CollabStep): Promise<{ conversation: CollabConversation; created: boolean }> {
    // One statement: the conversation and its lead step are kept together, the first time only.
    const { rows } = await this.db.query<{ created: number; conversation: ConversationRow }>(
      `with conv as (
         insert into agent_conversations (organization_id, id, channel, thread_ts, lead_agent, root_task_id, request, requested_by, is_founder_request, status, created_at, updated_at, completed_at)
         values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11::timestamptz, $12::timestamptz, $13::timestamptz)
         on conflict do nothing returning *
       ), lead as (
         insert into agent_steps (${STEP_COLUMNS})
         select ${placeholders(13).slice(1, -1)} where exists (select 1 from conv)
         returning id
       )
       select (select count(*) from conv)::int as created,
              coalesce((select row_to_json(conv) from conv), (select row_to_json(a) from agent_conversations a where a.organization_id = $1 and a.id = $2)) as conversation`,
      [c.organizationId, c.id, c.channel, c.threadTs, c.leadAgent, c.rootTaskId, c.request, c.requestedBy, c.isFounderRequest, c.status, c.createdAt, c.updatedAt, c.completedAt, ...stepValues(lead)],
    );
    const row = rows[0]!;
    return { conversation: toConversation(row.conversation), created: Number(row.created) === 1 };
  }

  async getConversation(org: string, id: string): Promise<CollabConversation | null> {
    const { rows } = await this.db.query<ConversationRow>("select * from agent_conversations where organization_id = $1 and id = $2", [org, id]);
    return rows[0] ? toConversation(rows[0]) : null;
  }

  async listConversations(org: string, filter: { status?: CollabConversationStatus }, limit: number): Promise<CollabConversation[]> {
    const { rows } = await this.db.query<ConversationRow>(
      "select * from agent_conversations where organization_id = $1 and ($2::text is null or status = $2) order by created_at desc, id desc limit $3",
      [org, filter.status ?? null, Math.max(0, Math.floor(limit))],
    );
    return rows.map(toConversation);
  }

  async unfinishedConversations(org: string, limit: number): Promise<CollabConversation[]> {
    const { rows } = await this.db.query<ConversationRow>(
      "select * from agent_conversations where organization_id = $1 and status in ('working', 'waiting') order by created_at, id limit $2",
      [org, Math.max(0, Math.floor(limit))],
    );
    return rows.map(toConversation);
  }

  async listSteps(org: string, conversationId: string): Promise<CollabStep[]> {
    const { rows } = await this.db.query<StepRow>(`select * from agent_steps where organization_id = $1 and conversation_id = $2 order by created_at, ${KIND_ORDER}, id`, [org, conversationId]);
    // The same order as everywhere else, rounds included, so steps saved in the same instant still read in turn.
    return rows.map(toStep).sort(collabStepOrder);
  }

  async insertSteps(steps: readonly CollabStep[]): Promise<void> {
    if (!steps.length) return;
    const values = steps.map((_, i) => placeholders(i * 19)).join(", ");
    await this.db.query(`insert into agent_steps (${STEP_COLUMNS}) values ${values} on conflict do nothing`, steps.flatMap(stepValues));
  }

  async claimStep(org: string, agents: readonly SlackAgent[], lease: CollabLease): Promise<CollabStep | null> {
    if (!agents.length) return null;
    // The pick and the claim are one statement, so two runtimes never hold the same step.
    const { rows } = await this.db.query<StepRow>(
      `update agent_steps
         set status = 'claimed', lease_id = $3, claimed_at = $4::timestamptz, lease_expires_at = $5::timestamptz, attempts = attempts + 1
       where organization_id = $1 and ${unheld("$4")}
         and id = (
           select id from agent_steps
           where organization_id = $1 and agent = any($2::text[]) and ${unheld("$4")}
           order by created_at, ${KIND_ORDER}, id limit 1 for update skip locked
         )
       returning *`,
      [org, [...agents], lease.leaseId, lease.claimedAt, lease.expiresAt],
    );
    return rows[0] ? toStep(rows[0]) : null;
  }

  private async held(org: string, stepId: string, leaseId: string, set: string, value: unknown): Promise<CollabStep | null> {
    const { rows } = await this.db.query<StepRow>(
      `update agent_steps set ${set} where organization_id = $1 and id = $2 and status = 'claimed' and lease_id = $3 returning *`,
      [org, stepId, leaseId, value],
    );
    return rows[0] ? toStep(rows[0]) : null;
  }

  renewStep(org: string, stepId: string, leaseId: string, expiresAt: string) {
    return this.held(org, stepId, leaseId, "lease_expires_at = $4::timestamptz", expiresAt);
  }

  async countConversationsSince(org: string, since: string, requestedBy?: readonly string[]): Promise<number> {
    const { rows } = await this.db.query<{ n: number }>(
      "select count(*)::int as n from agent_conversations where organization_id = $1 and created_at >= $2::timestamptz and ($3::text[] is null or requested_by = any($3::text[]))",
      [org, since, requestedBy ? [...requestedBy] : null],
    );
    return Number(rows[0]?.n ?? 0);
  }

  saveOutput(org: string, stepId: string, leaseId: string, output: CollabOutput) {
    return this.held(org, stepId, leaseId, "output = coalesce(output, $4::jsonb)", JSON.stringify(output));
  }

  saveApproval(org: string, stepId: string, leaseId: string, approvalId: string) {
    return this.held(org, stepId, leaseId, "approval_id = coalesce(approval_id, $4)", approvalId);
  }

  saveReply(org: string, stepId: string, leaseId: string, replyTs: string) {
    return this.held(org, stepId, leaseId, "reply_ts = coalesce(reply_ts, $4)", replyTs);
  }

  async finishStep(org: string, stepId: string, leaseId: string | null, end: { status: "completed" | "blocked"; at: string; reason: string | null }): Promise<CollabStep | null> {
    const { rows } = await this.db.query<StepRow>(
      `update agent_steps set status = $4, completed_at = $5::timestamptz, blocked_reason = case when $4 = 'blocked' then $6 else null end
       where organization_id = $1 and id = $2
         and (case when $3::text is null then ${unheld("$5")} else status = 'claimed' and lease_id = $3 end)
       returning *`,
      [org, stepId, leaseId, end.status, end.at, end.reason],
    );
    return rows[0] ? toStep(rows[0]) : null;
  }

  async setConversationStatus(org: string, id: string, status: CollabConversationStatus, at: string): Promise<boolean> {
    const { rows } = await this.db.query<{ id: string }>(
      `update agent_conversations set status = $3, updated_at = $4::timestamptz,
         completed_at = case when $3 in ('completed', 'blocked') then $4::timestamptz else completed_at end
       where organization_id = $1 and id = $2 and status <> $3 and status not in ('completed', 'blocked')
       returning id`,
      [org, id, status, at],
    );
    return rows.length === 1;
  }

  async appendCollabAudit(e: CollabAuditEntry): Promise<void> {
    await this.db.query(
      "insert into agent_collab_audit (organization_id, at, action, conversation_id, step_id, agent, reason) values ($1, $2::timestamptz, $3, $4, $5, $6, $7)",
      [e.organizationId, e.at, e.action, e.conversationId, e.stepId, e.agent, e.reason],
    );
  }
}
