# Threshold calibration

Some department rules raise a recommendation once a number crosses a threshold: a customer has waited a set number of open hours for a reply, a bench job has sat in a stage too many days, or a job has lost too much metal. The defaults are sensible for a typical jewelry store. The right value for one store depends on how that store actually works, though. A shop that casts in house moves faster than one that sends casting out, and a busy counter answers slower than a quiet one.

Threshold calibration reads the store's own history and suggests a value for each of these settings, with the evidence behind it. It only suggests. Nothing it does changes a setting. An operator reads the suggestions, decides, and changes the instance's settings in the usual way if they want to.

## What it calibrates

| Setting | What is measured | Suggestion |
| --- | --- | --- |
| `AWAITING_REPLY_HOURS` | For each customer, the open hours from their first unanswered message to the store's answer on any channel. It is counted the way clienteling's [awaiting-reply rule](departments/README.md#customers-waiting-on-a-reply) counts it: on the store's clock, in `STORE_HOURS`, skipping `STORE_CLOSED_DATES`, with references linked into customers across channels | The 90th percentile, rounded up to a whole hour, within the setting's 1 to 72 |
| `BENCH_STAGE_LIMIT_DAYS`, one per stage | For each spell a bench job spent in design, casting, setting, finishing, quality control or on hold, the whole days from entering the stage to moving to another one. It is counted the way the [stuck rule](departments/bench.md) counts it | The 90th percentile, at least 1 day, written per stage (`casting=5`) |
| `BENCH_METAL_LOSS_PERCENT` | For each finished job weighed in and out, the metal lost across its stages as a percent of the most issued to it. It is worked out the way the [metal-loss rule](departments/bench.md) works it out, to the milligram | The 90th percentile, rounded up to a tenth of a percent, within the setting's 0.1 to 50 |

A suggestion at the 90th percentile means the rule would raise roughly the slowest or worst tenth of what the store usually does.

Other numbers the rules use, such as inventory's 270 days before a piece counts as aged, or repairs' 30 days before a ready piece gets a reminder, are fixed in code. They aren't settings yet, so there is nothing to calibrate for them. A setting added for one of them can join this list.

## The evidence

Each suggestion comes with:

- **`current`**: what the rule runs with now. This is the instance's own setting, or the default when the setting isn't set.
- **`suggested`** and **`change`**: the suggested value, and whether it would `raise`, `lower` or `keep` the current one.
- **`sample`**: how many finished observations the suggestion is drawn from. These are answered waits, spells that ended, or jobs that closed. A wait still open, a spell still going or a job still at the bench can't be measured to its end, so it isn't in the sample.
- **`distribution`**: the median, the 90th percentile and the largest observation, in the setting's unit.
- **`wouldRaise`**: how many of the period's observations the rule would have raised at the current value and at the suggested one, out of how many it judged. Open waits and spells count here, measured up to now, because the rule judges them too. These counts are per wait, spell or job. The awaiting-reply rule groups customers who haven't bought into one recommendation, so the number of recommendations it raises can be smaller than the count.
- **`confidence`**: `low` under 50 observations, `medium` under 200, and `high` from 200 on.
- **`basis`**: what was measured, in one sentence.

**No suggestion is made from fewer than 20 observations.** With fewer, `suggested`, `change` and `confidence` are `null`, and `reason` says how many there were and that 20 are needed. With none at all, it says there is nothing to suggest from. The counts at the current value are still given.

The report also carries the period, the percentile used, the minimum sample, and a note that nothing in it changes a setting. A suggestion describes what is usual for this store, not what is good. A store that answers slowly gets a slow suggestion, so keeping a stricter value can be the right call.

## The rules

- **The period is store days.** By default it is the last 180 days on the store's calendar, in `STORE_TIME_ZONE`, up to now. `?days=` picks anywhere from 7 to 730. An observation belongs to the period when it started in it: the customer's first unanswered message, the job's entry into the stage, or the job's last weighing.
- **Only the organization's own history is read.** The instance reads its own organization's signals and drops any other organization's that a store hands back.
- **The result is deterministic.** The same history, settings and time give the same report, whatever order the history is read in.
- **A wait is measured for at most 14 days.** After that the awaiting-reply rule leaves a message alone (`REPLY_LOOKBACK_DAYS`). A wait answered later than that isn't in the sample, but it still counts as one the rule would have raised.
- **History is read up to 100,000 signals per rule.** If a store has more, the oldest are left out and `truncated` is `true`. Ask for a shorter period then.
- **It is read-only.** No event, signal, recommendation or setting is written.

## Asking for it

`GET /v1/thresholds/suggestions` with the instance key. The support key gets 403, because the suggestions are worked out from the store's own customers and bench jobs. An instance not given its settings answers 503.

```sh
curl -H "Authorization: Bearer $INSTANCE_API_KEY" "https://<instance-host>/v1/thresholds/suggestions?days=90"
```

```json
{
  "thresholds": {
    "period": { "startDay": "2026-09-03", "endDay": "2026-12-01", "timeZone": "America/Chicago", "days": 90, "from": "…", "to": "…" },
    "percentile": 0.9,
    "minimumSample": 20,
    "truncated": false,
    "suggestions": [
      {
        "setting": "AWAITING_REPLY_HOURS",
        "unit": "business hours",
        "current": 6,
        "suggested": 3,
        "change": "lower",
        "sample": 30,
        "minimumSample": 20,
        "confidence": "low",
        "distribution": { "median": 1, "p90": 3, "max": 7 },
        "wouldRaise": { "current": 4, "suggested": 11, "of": 31, "what": "customer waits for a reply" },
        "basis": "Open hours, on the store's clock, …"
      },
      {
        "setting": "BENCH_STAGE_LIMIT_DAYS",
        "stage": "finishing",
        "unit": "days",
        "current": 3,
        "suggested": null,
        "change": null,
        "sample": 5,
        "confidence": null,
        "reason": "only 5 finished spells in finishing and polish in the period; at least 20 are needed before a suggestion means anything",
        "…": "…"
      }
    ],
    "note": "Suggestions only: nothing here changes a setting. …"
  }
}
```

`npm run thresholds` calls one instance and prints the same report as text, or as JSON with `--json`. It reads the instance key from `INSTANCE_API_KEY`, never from a flag, sends it only to this route on the instance's own host, and follows no redirect.

```sh
INSTANCE_API_KEY=... npm run thresholds -- --url https://<instance-host>
INSTANCE_API_KEY=... npm run thresholds -- --url https://<instance-host> --days 90 --json
```

To take a suggestion, change the setting as in [store hours](deployment/instances.md#store-hours) or [bench limits](deployment/instances.md#bench-limits), and restart the instance.

In code, `suggestThresholds` works out the report from signals already read, and `readThresholdSuggestions` reads them from the store first. Both are in `packages/server/src/thresholds.ts`.
