# 2026-12-24: Several prepared forms in one answer

#3890, step 12 of #3882. «Купих 100 кг селитра и 20 л глифозат» is two records.
The loop kept only the last prepared form, so the first was lost without a word.

## How it works

- `answer.proposals` lists every prepared form in the order it was asked for, as
  `{ id, kind, draft }`. The app shows each one, and the person saves each one.
- The app asks for it by adding the word `several` to `X-Agrent-Proposals`.
- `answer.proposal` is still sent and repeats the last form.
- Every form goes through the outgoing text scan. One unclean form discards the
  whole answer.

## Decisions

- **The id is the idempotency key.** Pressing «Запази» twice on one form is one
  record. Two forms that look alike stay two.
- **The same form prepared twice in one turn is one form.** The model repeats a
  call now and then, and nobody would notice the second record.
- **Forms are counted apart from reads:** at most 8 forms and 4 reads. Under the
  one limit of four calls a fifth purchase was dropped.
- **An app without the word keeps the old limit.** The model is told that only
  the last form is shown, so it can say which one and ask for the rest again.
- **A call over the limit now gets a result**, «Not done». Without one the
  provider refuses the next request, and the person got an error instead of the
  part that was done.
