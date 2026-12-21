import type { SlackAgent } from "@karatos/core";

/**
 * Scheduled check-ins: once a day, at a set hour on the store's clock, KaratOS posts a top-level message in the
 * council channel that @mentions the lead agent with a standing request, and once a week a review of gaps in the
 * system. The post wakes the lead like any agent's top-level mention (see wakeFromAgents in slack-events.ts), so the
 * agents start the day's work with each other without anyone asking. Each post is claimed once in the store before
 * it is sent, so restarts and a second instance never post twice.
 */
export interface AgentCheckInsOptions {
  /** The store's time zone, such as America/Chicago. */
  timeZone: string;
  /** Local hour, 0 to 23, of the daily check-in. */
  hour: number;
  /** Day of the weekly gaps review ("monday" … "sunday"), or null for none. */
  gapsWeekday: string | null;
  channel: string;
  /** KaratOS's bot token: the check-in is its post. */
  token: string;
  /** Who leads: the agent mentioned, with the others it should bring in. */
  lead: { agent: SlackAgent; botUserId: string };
  others: { agent: SlackAgent; botUserId: string }[];
  postMessage: (token: string, body: { channel: string; text: string }) => Promise<{ ok: boolean; ts?: string; error?: string }>;
  /** Claims a key once; true only the first time it's seen. */
  claimOnce: (key: string) => Promise<boolean>;
  now?: () => Date;
  log?: (fields: Record<string, unknown>) => void;
}

/** How many hours after the set hour a late start (a restart, a deploy) still posts the day's check-in. */
export const CHECK_IN_GRACE_HOURS = 3;

function local(at: Date, timeZone: string): { date: string; hour: number; weekday: string } {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-US", { timeZone, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", hourCycle: "h23", weekday: "long" })
      .formatToParts(at)
      .map((p) => [p.type, p.value]),
  );
  return { date: `${parts.year}${parts.month}${parts.day}`, hour: Number(parts.hour), weekday: String(parts.weekday).toLowerCase() };
}

export function checkInText(kind: "daily" | "gaps", lead: string, others: string[]): string {
  const team = others.length ? ` Bring in ${others.join(" and ")}.` : "";
  const rule = " Anything that spends money, publishes, contacts a customer or changes access goes to the founders for approval first.";
  return kind === "daily"
    ? `${lead} Morning check-in:${team} What are today's top 3 moves for online sales and custom leads, who owns each, and what's blocked? Close with one line the founders can act on.${rule}`
    : `${lead} Weekly gaps review:${team} What in our systems is broken, missing or slowing us down? List the top gaps, each with a proposed fix and an owner.${rule}`;
}

export function createAgentCheckIns(options: AgentCheckInsOptions) {
  const now = options.now ?? (() => new Date());
  const log = options.log ?? ((fields) => console.log(JSON.stringify({ msg: "agent check-ins", ...fields })));
  const lead = `<@${options.lead.botUserId}>`;
  const others = options.others.map((o) => `<@${o.botUserId}>`);

  async function post(kind: "daily" | "gaps", date: string): Promise<boolean> {
    // Claimed before posting: a post that fails is logged, never repeated by another instance.
    if (!(await options.claimOnce(`EvCHECKIN${kind === "daily" ? "D" : "G"}${date}`))) return false;
    const posted = await options.postMessage(options.token, { channel: options.channel, text: checkInText(kind, lead, others) });
    log({ action: posted.ok ? "posted" : "post_failed", kind, date, reason: posted.ok ? null : posted.error ?? null });
    return posted.ok;
  }

  /** Posts whatever is due now. Answers the kinds posted. */
  async function tick(): Promise<string[]> {
    const t = local(now(), options.timeZone);
    if (t.hour < options.hour || t.hour >= options.hour + CHECK_IN_GRACE_HOURS) return [];
    const done: string[] = [];
    if (await post("daily", t.date)) done.push("daily");
    if (options.gapsWeekday === t.weekday && (await post("gaps", t.date))) done.push("gaps");
    return done;
  }

  let timer: ReturnType<typeof setInterval> | null = null;
  return {
    tick,
    start(everyMs = 60_000) {
      if (timer) return;
      const run = () => void tick().catch((error: unknown) => log({ action: "tick_failed", reason: (error as Error).message }));
      run();
      timer = setInterval(run, everyMs);
    },
    stop() {
      if (timer) clearInterval(timer);
      timer = null;
    },
  };
}
