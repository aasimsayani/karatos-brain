/**
 * The money list: one ranked list of the actions most likely to bring in
 * revenue today, worked out from what the instance already keeps (see
 * @karatos/retail's money list). The list itself is worked out each time it
 * is read; what is kept here is only what a person did with an item: marked
 * it done, or snoozed it until a time. KaratOS sends nothing to a customer or
 * a vendor from the list.
 */

/** What a person can do with an item on the list. */
export const MONEY_LIST_STATES = ["done", "snoozed"] as const;
export type MoneyListState = (typeof MONEY_LIST_STATES)[number];

/** A note a person leaves when marking an item is cut to this many characters. */
export const MONEY_LIST_NOTE_MAX = 500;

/** The longest an item can be snoozed for, in days. */
export const MONEY_LIST_SNOOZE_MAX_DAYS = 90;

/**
 * What a person did with one opportunity on the list. Kept per opportunity
 * (`mop_…`), so a customer's entry that gains a new opportunity later shows
 * again with only the new one.
 */
export interface MoneyListAction {
  organizationId: string;
  /** The opportunity's stable id, `mop_` and 16 hex characters. */
  opportunityId: string;
  /** The list entry it was marked through, `ml_` and 16 hex characters. */
  itemId: string;
  state: MoneyListState;
  /** For a snooze, when the opportunity shows again. Null when done. */
  until: string | null;
  /** Who marked it, as they gave their name. */
  actor: string;
  note: string | null;
  recordedAt: string;
}

/** Where what people did with the list is kept. */
export interface MoneyListStore {
  /** Saves each action, replacing the one for the same opportunity. */
  saveActions(organizationId: string, actions: readonly MoneyListAction[]): Promise<void>;
  /** Every action kept for the organization, latest first. */
  listActions(organizationId: string): Promise<MoneyListAction[]>;
}

/** Latest first, then by opportunity, so a list reads the same every time. */
export function byRecordedAt(a: MoneyListAction, b: MoneyListAction): number {
  return b.recordedAt.localeCompare(a.recordedAt) || a.opportunityId.localeCompare(b.opportunityId);
}

/** Whether an action still hides its opportunity at `now`: done always does, a snooze until its time. */
export function actionHides(action: MoneyListAction, now: string): boolean {
  return action.state === "done" || (action.until !== null && Date.parse(action.until) > Date.parse(now));
}

/** Actions in memory, for tests and tools. */
export class InMemoryMoneyListStore implements MoneyListStore {
  private readonly actions = new Map<string, MoneyListAction>();

  async saveActions(organizationId: string, actions: readonly MoneyListAction[]): Promise<void> {
    for (const action of actions) {
      if (action.organizationId !== organizationId) throw new Error("a money list action must belong to the organization it is saved for");
      this.actions.set(`${organizationId}\u0000${action.opportunityId}`, structuredClone(action));
    }
  }

  async listActions(organizationId: string): Promise<MoneyListAction[]> {
    return [...this.actions.values()]
      .filter((a) => a.organizationId === organizationId)
      .sort(byRecordedAt)
      .map((a) => structuredClone(a));
  }
}
