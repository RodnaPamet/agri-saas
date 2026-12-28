# Runbook: Weekly Connected Farms (#1203 section 5, #3865)

**The question.** In how many farms did somebody get an answer from another
farm this week? This is the plan's main success number: **at least 30** in beta
and **at least 300** within 90 days of launch.

It is a report, not a guard. Nothing in the application reads it and nothing
happens automatically because of it.

## When

- **Once before launch**, for a baseline. Without it the first weeks after
  launch have nothing to be compared with.
- After launch, once a week or whenever somebody asks. Every past week is
  worked out again from the stored messages, so a run that was missed costs
  nothing.

## How

On the VM, as the database owner role. Through the application role every count
would read zero.

```bash
gcloud compute ssh agrent --zone europe-west1-b --command \
  "cd /opt/agrent && sudo docker exec -i agrent-db sh -c 'psql -v ON_ERROR_STOP=1 \
     -U \"\$POSTGRES_USER\" -d \"\$POSTGRES_DB\" -v since=\"<YYYY-MM-DD>\"'" \
  < docs/runbooks/weekly-connected-farms.sql
```

`since` is any date. The report starts with the week that date falls in. Weeks
run Monday to Sunday, Bulgarian time.

The script runs in a `READ ONLY` transaction and rolls it back. It prints counts
only: no names, texts, user ids or farm ids.

## Reading it

1. **`0.1 rls_bypassed` must be `true`.** If it is `false`, stop: the role is
   the wrong one, and every number below is a false zero.
2. **`0.2`** is the size of each table. A zero there means "nothing was ever
   written", which is not the same as "nobody answered".
3. **`1 replies_without_a_farm`** counts replies where one side has no farm
   recorded. They are in none of the counts, so a large number means the result
   is an undercount. Report it beside the result.
4. **Section 2 is the number.** One line per week. The week still running ends
   in `_incomplete`; do not compare it with a finished one.
5. **Section 3 says where it happened**: channels, direct messages, «Борса».
   The three do not add up to section 2, because a farm answered in two places
   is still one farm.

Compare section 2 with the targets only for finished weeks.

## What counts

| place | a reply is |
|---|---|
| channel | a reply under somebody's post, by another person from another farm. Automatic cards are nobody's post |
| direct message | a message in a conversation where the other person had already written |
| «Борса» | a message in a thread where the other farm had already written |

The farm that RECEIVED the reply is counted. A reply its author later deleted
still counts. A channel or «Борса» message taken down by moderation does not; a
direct message cannot be taken down.

## What it does not tell you

- **Your own farms are in it.** The platform's farm and any test farm are
  counted like the rest. While there are only a few farms, subtract them by
  hand and say that you did.
- **Past weeks can go down a little.** Erasing a person or a farm removes the
  farm from their channel posts and direct conversations (those replies move to
  line 1), and direct messages are to be deleted 24 months after the last one
  (OD65). Keep the baseline figures you sent; do not recompute
  them a year later.
- **A channel message sent with no farm** is in line 1, not in the result.

The SQL runs against a database with made-up rows, and its counts are checked,
in `tests/integration/weekly-connected-farms-sql.test.ts`. Change the two
together.
