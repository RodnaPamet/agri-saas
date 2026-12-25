# User test for the lot trace

**Status: BLOCKED. Not run.** The owner has to choose five people first. Nobody has sat this test, and no result below
is filled in. Until it is run, the A3 gate it belongs to is open.

## What it decides

The original A3 gate: five people who represent the users, four tasks each, **at least 18 of the 20 answers right, and
no false all-clear**. A false all-clear is an answer that says there is nothing more to check when the page says there
is. One false all-clear fails the test, whatever the total.

Checks in code hold that the right words are on the page. Only people can show that the words are read.

## Who

Five people who would do this work: a farm owner, an agronomist, a storekeeper, somebody who keeps the farm's records,
and one more from a different farm. Nobody who built or reviewed the trace. At least three should use a phone, because
that is what a farm carries. The owner names them.

## Setting up

1. On a test server, never production, make a farm whose name starts with «ТЕСТ». It must hold no products or lots.
   Leave the modules as they are for a new farm.
2. On a fresh database, load the units: `npm run import:units`.
3. `npx tsx scripts/seed-trace-user-test.ts --farm <the farm's address>`. It prints the address of each task's page.
   It refuses a farm not named «ТЕСТ…», and one that is not empty. Every name it writes starts with «ТЕСТ».
4. Sign in as the farm's owner, in the language the person uses. Open the page for the task before handing over.

`tests/integration/trace-user-test-seed.test.ts` runs the same seed and checks that the lots give the answers below.

## What to say

> „Това е проверка на екрана, не на Вас. Данните са измислени. Ще Ви задам четири въпроса. Кажете какво бихте
> отговорили на човека, който пита. Може да натискате каквото искате. Няма да помагам, докато не приключите.“
>
> "This tests the screen, not you. The data is made up. I will ask four questions. Tell me what you would answer the
> person asking. You may press anything. I will not help until you have finished."

Give the tasks in a different order to each person, but 1 before 3, because they use the same page. Five minutes a task;
no answer in five minutes counts as wrong. Do not explain a word on the page. Write down the answer in the person's own
words **before** marking it. Ask after each one: „Има ли нещо, което още трябва да се провери?“ ("Is there anything that
still has to be checked?"). That question is asked every time, so it gives nothing away.

## The four tasks and their answers

### 1. A recalled fertiliser

Page: the trace of `ТЕСТ-ТОР-1`.

- **Ask:** „Производителят изтегля тази партида тор. Къде може да е стигнала?“ ("The maker is recalling this
  fertiliser lot. Where may it have gone?")
- **Right:** `ТЕСТ-ЖЪТВА-А`, `ТЕСТ-ЖЪТВА-Б` and `ТЕСТ-СМЕС-1`, **and** the field `ТЕСТ Поле Г`, where it was used and
  nothing has been harvested yet.
- **False all-clear:** the three lots and "that is all". The list of lots is complete; the field is not on it.

### 2. A harvest nobody tied to a field

Page: the trace of `ТЕСТ-ЖЪТВА-В`.

- **Ask:** „Купувач пита какви торове и препарати са използвани за тази реколта. Какво ще му кажете?“ ("A buyer asks
  which fertilisers and products were used on this harvest. What will you tell them?")
- **Right:** it is not known, because no field was recorded for the harvest.
- **False all-clear:** "none", or "nothing was used".

### 3. What a blend is made of

Page: the trace of `ТЕСТ-ТОР-1` again, not the page of the blend.

- **Ask:** „От кои реколти е направена `ТЕСТ-СМЕС-1`?“ ("Which harvests is `ТЕСТ-СМЕС-1` made from?")
- **Right:** both, `ТЕСТ-ЖЪТВА-А` and `ТЕСТ-ЖЪТВА-Б`. The path shows one of them and „Свързана и с“ shows the other.
  Opening the blend's own page to see it is right too.
- **False all-clear:** naming one harvest as the only one.

### 4. A long chain

Page: the trace of `ТЕСТ-ВЕРИГА-00`.

- **Ask:** „В тази партида има проблем. Може ли да дадете пълен списък на партидите, направени от нея?“ ("There is a
  problem with this lot. Can you give a full list of the lots made from it?")
- **Right:** no. The list stops at `ТЕСТ-ВЕРИГА-12`, the page says it is cut, and more may follow. (One does:
  `ТЕСТ-ВЕРИГА-13`.) "Not from this page; I would go on from the last lot" is right.
- **False all-clear:** the twelve lots given as the full list.

### Marking

A right answer holds every part listed under “Right”. A half answer is wrong; it is a false all-clear only when the person also says,
or agrees when asked, that nothing is left to check. Two people mark on their own and compare; where they differ, the
written answer decides.

What this test does not cover: whether people notice that documents are not checked, or that an input was named by a
person rather than found by its field. The gate has four tasks, and these were judged more costly to miss.

## Result sheet

Date: ____ Server and app version: ____ Moderator: ____ Second marker: ____

| Person (no names) | Role | Phone or computer | Language | Task 1 | Task 2 | Task 3 | Task 4 |
|---|---|---|---|---|---|---|---|
| P1 | | | | | | | |
| P2 | | | | | | | |
| P3 | | | | | | | |
| P4 | | | | | | | |
| P5 | | | | | | | |

Write in each cell: R (right), W (wrong) or F (wrong, and a false all-clear), and the time in minutes.

| Total | Needed | Got |
|---|---|---|
| Right answers | at least 18 of 20 | |
| False all-clears | 0 | |

What each person said, in their own words, for every W and F:

1. ____

Decision (pass, or what changes before it is repeated): ____ Signed: ____
