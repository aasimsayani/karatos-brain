import type { SlackAgent, SlackAgentStore, SlackAgentTask, SlackAgentTaskStatus, SlackEventReceipt, SlackLease, SlackListenerAuditEntry } from "@karatos/core";
import type { SqlClient } from "./client.js";

type Time = Date | string;

interface TaskRow {
  organization_id: string;
  id: string;
  agent: SlackAgent;
  app_id: string;
  event_id: string;
  event_type: SlackAgentTask["eventType"];
  channel: string;
  thread_ts: string;
  message_ts: string;
  text: string;
  author: string;
  is_founder_approval: boolean;
  status: SlackAgentTaskStatus;
  created_at: Time;
  claimed_at: Time | null;
  lease_id: string | null;
  lease_expires_at: Time | null;
  attempts: number;
  completed_at: Time | null;
  reply_ts: string | null;
}

const iso = (value: Time) => (value instanceof Date ? value.toISOString() : new Date(value).toISOString());
const isoOrNull = (value: Time | null) => (value === null ? null : iso(value));

function toTask(r: TaskRow): SlackAgentTask {
  return {
    id: r.id,
    organizationId: r.organization_id,
    agent: r.agent,
    appId: r.app_id,
    eventId: r.event_id,
    eventType: r.event_type,
    channel: r.channel,
    threadTs: r.thread_ts,
    messageTs: r.message_ts,
    text: r.text,
    author: r.author,
    isFounderApproval: r.is_founder_approval,
    status: r.status,
    createdAt: iso(r.created_at),
    claimedAt: isoOrNull(r.claimed_at),
    leaseId: r.lease_id,
    leaseExpiresAt: isoOrNull(r.lease_expires_at),
    attempts: Number(r.attempts),
    completedAt: isoOrNull(r.completed_at),
    replyTs: r.reply_ts,
  };
}

/** A task the agent may claim at $n: pending, or claimed with its lease run out. */
const claimable = (at: string) => `(status = 'pending' or (status = 'claimed' and lease_expires_at <= ${at}::timestamptz))`;

/** SlackAgentStore over the slack_event_receipts, slack_agent_tasks and slack_listener_audit tables. Each change is a single statement. */
export class PostgresSlackAgentStore implements SlackAgentStore {
  constructor(private readonly db: SqlClient) {}

  async recordSlackEvent(receipt: SlackEventReceipt, task: SlackAgentTask | null): Promise<{ firstSeen: boolean; task: SlackAgentTask | null }> {
    // One statement: the receipt and the task are kept together or not at all, and the task only on first sight.
    const { rows } = await this.db.query<{ first_seen: number; task: TaskRow | null }>(
      `with receipt as (
         insert into slack_event_receipts (organization_id, app_id, event_id, received_at) values ($1, $2, $3, $4::timestamptz)
         on conflict do nothing returning event_id
       ), inserted as (
         insert into slack_agent_tasks (organization_id, id, agent, app_id, event_id, event_type, channel, thread_ts, message_ts, text, author, is_founder_approval, status, created_at)
         select $1, $5, $6, $2, $3, $7, $8, $9, $10, $11, $12, $13, 'pending', $4::timestamptz
         where $5::text is not null and exists (select 1 from receipt)
         on conflict (organization_id, agent, channel, message_ts) do nothing
         returning *
       )
       select (select count(*) from receipt)::int as first_seen, (select row_to_json(inserted) from inserted) as task`,
      [
        receipt.organizationId,
        receipt.appId,
        receipt.eventId,
        receipt.at,
        task?.id ?? null,
        task?.agent ?? null,
        task?.eventType ?? null,
        task?.channel ?? null,
        task?.threadTs ?? null,
        task?.messageTs ?? null,
        task?.text ?? null,
        task?.author ?? null,
        task?.isFounderApproval ?? null,
      ],
    );
    const row = rows[0]!;
    return { firstSeen: Number(row.first_seen) === 1, task: row.task ? toTask(row.task) : null };
  }

  async getSlackTask(organizationId: string, agent: SlackAgent, id: string): Promise<SlackAgentTask | null> {
    const { rows } = await this.db.query<TaskRow>("select * from slack_agent_tasks where organization_id = $1 and agent = $2 and id = $3", [organizationId, agent, id]);
    return rows[0] ? toTask(rows[0]) : null;
  }

  async listSlackTasks(organizationId: string, agent: SlackAgent, status: SlackAgentTaskStatus, now: string, limit: number): Promise<SlackAgentTask[]> {
    const which =
      status === "pending" ? claimable("$3") : status === "claimed" ? "(status = 'claimed' and lease_expires_at > $3::timestamptz)" : "(status = 'completed' and $3::text is not null)";
    const { rows } = await this.db.query<TaskRow>(
      `select * from slack_agent_tasks where organization_id = $1 and agent = $2 and ${which} order by created_at, id limit $4`,
      [organizationId, agent, now, Math.max(0, Math.floor(limit))],
    );
    return rows.map(toTask);
  }

  async claimSlackTask(organizationId: string, agent: SlackAgent, id: string | null, lease: SlackLease): Promise<SlackAgentTask | null> {
    // The pick and the claim are one statement, and the claim checks the task is still claimable, so two agents
    // polling at once never both hold the same task.
    const { rows } = await this.db.query<TaskRow>(
      `update slack_agent_tasks
         set status = 'claimed', lease_id = $4, claimed_at = $5::timestamptz, lease_expires_at = $6::timestamptz, attempts = attempts + 1
       where organization_id = $1 and agent = $2 and ${claimable("$5")}
         and id = (
           select id from slack_agent_tasks
           where organization_id = $1 and agent = $2 and ($3::text is null or id = $3) and ${claimable("$5")}
           order by created_at, id limit 1 for update skip locked
         )
       returning *`,
      [organizationId, agent, id, lease.leaseId, lease.claimedAt, lease.expiresAt],
    );
    return rows[0] ? toTask(rows[0]) : null;
  }

  async completeSlackTask(organizationId: string, agent: SlackAgent, id: string, leaseId: string, at: string, replyTs: string | null): Promise<SlackAgentTask | null> {
    const { rows } = await this.db.query<TaskRow>(
      `update slack_agent_tasks set status = 'completed', completed_at = $5::timestamptz, reply_ts = coalesce($6, reply_ts)
       where organization_id = $1 and agent = $2 and id = $3 and status = 'claimed' and lease_id = $4
       returning *`,
      [organizationId, agent, id, leaseId, at, replyTs],
    );
    return rows[0] ? toTask(rows[0]) : null;
  }

  async appendSlackAudit(entry: SlackListenerAuditEntry): Promise<void> {
    await this.db.query(
      `insert into slack_listener_audit (organization_id, at, action, agent, event_id, task_id, reason) values ($1, $2::timestamptz, $3, $4, $5, $6, $7)`,
      [entry.organizationId, entry.at, entry.action, entry.agent, entry.eventId, entry.taskId, entry.reason],
    );
  }
}
