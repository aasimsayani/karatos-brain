import { randomUUID } from "node:crypto";
import { WorkError, type WorkAuditDraft } from "./work.js";

/**
 * Approval requests: a named person's go-ahead for one consequential action,
 * bound to the data it was based on.
 *
 * An approval names its scope (the action, such as "hubspot:add_note"), why
 * it is wanted, any conditions, who asked and when, and a data version: a
 * hash or version id of the records the action is based on. It expires, and
 * it can only be used while the data version still matches, so a material
 * change means asking again.
 *
 * Gates come in two strengths. A soft gate is a business rule, such as a
 * deposit or procurement exception: an owner or admin may approve it. A hard
 * gate guards security, access or restricted data (finance, vendor vault,
 * access and secrets): only an owner may approve it, and no approval of any
 * kind lifts tenant isolation or authentication, since those are enforced
 * below this layer. Nobody approves their own request.
 *
 * Every approval belongs to a reasoning session, so its request and decision
 * are in that session's append-only audit trail.
 */

export const ROLES = ["owner", "admin", "staff"] as const;
export type Role = (typeof ROLES)[number];

/** A person acting on the instance, as worked out server-side from a verified identity. */
export interface Actor {
  /** Stable name for the audit trail, such as "slack:U012ABC" or "aasim". */
  name: string;
  role: Role;
}

export const APPROVAL_STATUSES = ["pending", "approved", "denied", "expired"] as const;
export type ApprovalStatus = (typeof APPROVAL_STATUSES)[number];
export type ApprovalGate = "soft" | "hard";

export interface ApprovalRequest {
  id: string;
  organizationId: string;
  sessionId: string;
  /** "integration:action", the same names as WriteAction. */
  scope: string;
  /** What will happen, in a sentence. */
  summary: string;
  reason: string;
  conditions: string | null;
  gate: ApprovalGate;
  /** The version of the data the action is based on. An approval only holds while it still matches. */
  dataVersion: string;
  requestedBy: string;
  requestedAt: string;
  expiresAt: string;
  status: ApprovalStatus;
  decidedBy: string | null;
  decidedAt: string | null;
  decisionNote: string | null;
}

export type ApprovalDecision = { status: "approved" | "denied" | "expired"; by: string; at: string; note: string | null };

/** Where approvals are kept. Each change writes its audit entry to the session's trail in the same step. */
export interface ApprovalStore {
  /** Saves a new approval if its session is open. Null when the session isn't open or doesn't exist. */
  insertApproval(approval: ApprovalRequest, audit: WorkAuditDraft): Promise<ApprovalRequest | null>;
  getApproval(organizationId: string, id: string): Promise<ApprovalRequest | null>;
  /** Most recently requested first. */
  listApprovals(organizationId: string, filter: { status?: ApprovalStatus; sessionId?: string }, limit: number): Promise<ApprovalRequest[]>;
  /** Decides a pending approval. Null when it isn't pending (someone decided first) or doesn't exist. */
  decideApproval(organizationId: string, id: string, decision: ApprovalDecision, audit: WorkAuditDraft): Promise<ApprovalRequest | null>;
}

/** Scopes behind a hard security gate: only an owner approves them. */
export const HARD_GATE_PREFIXES = ["finance:", "vendor_vault:", "access:", "secrets:", "capital_guard:"] as const;

export const APPROVAL_SCOPE = /^[a-z][a-z0-9_]{0,63}:[a-z][a-z0-9_]{0,63}$/;
export const DEFAULT_APPROVAL_HOURS = 24;
export const MAX_APPROVAL_HOURS = 168;

export function approvalGate(scope: string, extraHard: readonly string[] = []): ApprovalGate {
  return [...HARD_GATE_PREFIXES, ...extraHard].some((p) => scope === p || scope.startsWith(p)) ? "hard" : "soft";
}

/** Who may decide an approval behind a gate. */
export function canApprove(role: Role, gate: ApprovalGate): boolean {
  return gate === "hard" ? role === "owner" : role === "owner" || role === "admin";
}

export interface ApprovalServiceOptions {
  store: ApprovalStore;
  organizationId: string;
  now?: () => Date;
  newId?: () => string;
  /** More scope prefixes to put behind the hard gate. They can only make the gate stricter. */
  hardGatePrefixes?: readonly string[];
}

export interface NewApproval {
  sessionId: string;
  scope: string;
  summary: string;
  reason: string;
  conditions?: string;
  dataVersion: string;
  requester: Actor;
  hours?: number;
}

export type ApprovalCheck = { ok: true } | { ok: false; why: "not_approved" | "expired" | "data_changed" | "wrong_scope" };

const text = (value: string, max: number, what: string): string => {
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > max) throw new WorkError("invalid", `${what} must be 1 to ${max} characters`);
  return trimmed;
};

export function createApprovalService(options: ApprovalServiceOptions) {
  const { store, organizationId: org } = options;
  const now = options.now ?? (() => new Date());
  const newId = options.newId ?? (() => `apr_${randomUUID()}`);
  const hard = options.hardGatePrefixes ?? [];

  async function get(id: string): Promise<ApprovalRequest> {
    const found = await store.getApproval(org, id);
    if (!found) throw new WorkError("not_found", `no approval ${id}`);
    return found;
  }

  return {
    get,

    list(filter: { status?: ApprovalStatus; sessionId?: string }, limit = 50): Promise<ApprovalRequest[]> {
      return store.listApprovals(org, filter, Math.min(Math.max(limit, 1), 200));
    },

    async request(input: NewApproval): Promise<ApprovalRequest> {
      if (!APPROVAL_SCOPE.test(input.scope)) throw new WorkError("invalid", "scope must look like integration:action, such as hubspot:add_note");
      const hours = input.hours ?? DEFAULT_APPROVAL_HOURS;
      if (!Number.isInteger(hours) || hours < 1 || hours > MAX_APPROVAL_HOURS) throw new WorkError("invalid", `an approval lasts 1 to ${MAX_APPROVAL_HOURS} whole hours`);
      const at = now();
      const approval: ApprovalRequest = {
        id: newId(),
        organizationId: org,
        sessionId: input.sessionId,
        scope: input.scope,
        summary: text(input.summary, 500, "summary"),
        reason: text(input.reason, 1000, "reason"),
        conditions: input.conditions === undefined ? null : text(input.conditions, 1000, "conditions"),
        gate: approvalGate(input.scope, hard),
        dataVersion: text(input.dataVersion, 200, "dataVersion"),
        requestedBy: input.requester.name,
        requestedAt: at.toISOString(),
        expiresAt: new Date(at.getTime() + hours * 3_600_000).toISOString(),
        status: "pending",
        decidedBy: null,
        decidedAt: null,
        decisionNote: null,
      };
      const saved = await store.insertApproval(approval, {
        action: "approval.requested",
        actor: input.requester.name,
        at: approval.requestedAt,
        detail: { approvalId: approval.id, scope: approval.scope, gate: approval.gate, dataVersion: approval.dataVersion, expiresAt: approval.expiresAt },
      });
      if (!saved) throw new WorkError("conflict", `session ${input.sessionId} isn't open`);
      return saved;
    },

    /**
     * Approves or denies a pending request. The approver's role must clear
     * the gate, and nobody decides their own request. A request past its
     * expiry is marked expired instead, and the call is turned down.
     */
    async decide(id: string, input: { approver: Actor; decision: "approved" | "denied"; note?: string }): Promise<ApprovalRequest> {
      const found = await get(id);
      const at = now().toISOString();
      if (found.status !== "pending") throw new WorkError("conflict", `approval ${id} is already ${found.status}`);
      if (Date.parse(found.expiresAt) <= Date.parse(at)) {
        await store.decideApproval(org, id, { status: "expired", by: "brain", at, note: null }, { action: "approval.expired", actor: "brain", at, detail: { approvalId: id } });
        throw new WorkError("conflict", `approval ${id} expired at ${found.expiresAt}; ask again`);
      }
      if (input.approver.name === found.requestedBy) throw new WorkError("invalid", "nobody approves their own request");
      if (!canApprove(input.approver.role, found.gate)) {
        throw new WorkError("invalid", found.gate === "hard" ? "only an owner may decide a hard-gate approval" : "only an owner or admin may decide approvals");
      }
      const note = input.note === undefined ? null : text(input.note, 1000, "note");
      const decided = await store.decideApproval(
        org,
        id,
        { status: input.decision, by: input.approver.name, at, note },
        { action: input.decision === "approved" ? "approval.approved" : "approval.denied", actor: input.approver.name, at, detail: { approvalId: id, role: input.approver.role, gate: found.gate } },
      );
      if (!decided) throw new WorkError("conflict", `approval ${id} was decided by someone else first`);
      return decided;
    },

    /** Whether an approval still covers an action now: approved, for this scope, unexpired, and for the same data version. */
    check(approval: ApprovalRequest, scope: string, dataVersion: string): ApprovalCheck {
      if (approval.scope !== scope) return { ok: false, why: "wrong_scope" };
      if (approval.status !== "approved") return { ok: false, why: "not_approved" };
      if (Date.parse(approval.expiresAt) <= now().getTime()) return { ok: false, why: "expired" };
      if (approval.dataVersion !== dataVersion) return { ok: false, why: "data_changed" };
      return { ok: true };
    },
  };
}

export type ApprovalService = ReturnType<typeof createApprovalService>;
