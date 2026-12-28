# DSA transparency report — template / Доклад за прозрачност по АЦУ — образец

> **DRAFT for the owner and their lawyer (OD10). Not legal advice.**
> If the provider is a micro or small enterprise (see
> [`dsa-size-determination.md`](dsa-size-determination.md)), Art 15(2) DSA
> exempts it from publishing this report. The template exists so that a
> voluntary report can be published, and so the counts are ready if the status
> is lost. Remove this box before publishing.
>
> **Filling it:** every `{n.n:item}` placeholder is a row of
> [`dsa-transparency-counts.sql`](dsa-transparency-counts.sql) — section number
> and item name. Blanks (`____`) are facts that are not in the database. Publish
> counts only: no example content, no names, no identifiers.

---

## Български

### Доклад за прозрачност — Agrent

**Доставчик:** «Агрент ООД» · **ЕИК:** [ЕИК — регистрацията е в процес] · **Период:** от ____ до ____ (часова
зона: Europe/Sofia) · **Публикуван:** ____

Този доклад е изготвен съгласно чл. 15 от Регламент (ЕС) 2022/2065 („Акт за
цифровите услуги“, АЦУ). Всички числа са броеве. Не съдържат съдържание,
имена или други лични данни.

#### 1. Заповеди от държавни органи (чл. 9 и чл. 10)

| | Брой | Средно време за изпълнение |
|---|---|---|
| Заповеди за действие срещу незаконно съдържание | ____ | ____ |
| Заповеди за предоставяне на информация | ____ | ____ |

Разбивка по държава членка и вид незаконно съдържание: ____

#### 2. Уведомления от потребители и трети лица (чл. 16)

| | Брой |
|---|---|
| Общо получени уведомления | {1.1:total} |
| — подадени без вход в профил (публичен формуляр) | {1.1:anonymous} |
| — подадени от регистрирани потребители | {1.1:signed_in} |
| Подадени от доверени податели на сигнали | 0 — няма определени |

**По вид на твърдяното нарушение**

| Вид | Брой |
|---|---|
| Незаконно съдържание | {1.2:ILLEGAL_CONTENT} |
| Измама | {1.2:SCAM_OR_FRAUD} |
| Спам | {1.2:SPAM} |
| Тормоз или език на омразата | {1.2:HARASSMENT_OR_HATE} |
| Подвеждаща обява | {1.2:MISLEADING_LISTING} |
| Интелектуална собственост | {1.2:INTELLECTUAL_PROPERTY} |
| Лични данни | {1.2:PERSONAL_DATA} |
| Друго | {1.2:OTHER} |

**По вид съдържание:** обява {1.3:LISTING}, съобщение в борсата
{1.3:MESSAGE}, разговор в борсата {1.3:THREAD}, лично съобщение
{1.3:DIRECT_MESSAGE}, публикация в канал {1.3:CHANNEL_POST}, профил
{1.3:PROFILE}, потребителски профил {1.3:ACCOUNT}.

**Обработка:** решени {1.5:notices_decided}; медиана до решение
{1.5:median_hours_to_decision} ч; 90-ти перцентил
{1.5:p90_hours_to_decision} ч; нерешени към края на периода
{1.6:undecided_at_period_end}.

#### 3. Модерация по собствена инициатива и автоматизирани средства

| | Брой |
|---|---|
| Решения по уведомление | {2.2:on_notice} |
| Решения по собствена инициатива | {2.2:own_initiative} |
| Решения, взети от човек | {2.3:human} |
| Автоматизирани мерки | {2.3:automated} |

**Мерки по вид:** без действие {2.1:NONE}; премахнато съдържание
{2.1:CONTENT_REMOVED}; временно скрито автоматично {2.1:CONTENT_AUTO_HIDDEN};
възстановено съдържание {2.1:CONTENT_RESTORED}; забрана в канал
{2.1:CHANNEL_BANNED}; отменена забрана {2.1:CHANNEL_BAN_LIFTED}; спрян профил
{2.1:ACCOUNT_SUSPENDED}; закрит профил {2.1:ACCOUNT_TERMINATED};
върнат достъп до профил {2.1:ACCOUNT_SUSPENSION_LIFTED}.

**Автоматизирани средства.** Единственото автоматизирано средство временно
скрива публикация в канал, когато трима различни потребители от проверени
стопанства я сигнализират. Скриването е временно и се преглежда от човек.
Всяко друго решение се взема от човек. Модератор е управителят/собственикът на доставчика — едно лице (решение на собственика от 2026-12-21, OD35).
Обучение и помощ за модераторите: ____

#### 4. Изложения на мотивите (чл. 17)

Изпратени са {3.1:delivered_by_period_end} от {3.1:queued} изложения на
мотивите; неизпратени към края на периода {3.1:undelivered_at_period_end};
медиана до изпращане {3.2:median_hours_to_delivery} ч.

#### 5. Вътрешни жалби (чл. 20)

____ (Ако доставчикът е микро- или малко предприятие, чл. 20 не се прилага и
системата не е изградена. Посочете това изрично.)

---

## English

### Transparency report — Agrent

**Provider:** «Агрент ООД» (Agrent OOD) · **Company no. (ЕИК):** [ЕИК — registration in progress] · **Period:** ____ to ____
(Europe/Sofia) · **Published:** ____

This report is made under Article 15 of Regulation (EU) 2022/2065 (the Digital
Services Act). Every figure is a count. It contains no content, names or other
personal data.

#### 1. Orders from Member State authorities (Arts 9 and 10)

| | Count | Median time to give effect |
|---|---|---|
| Orders to act against illegal content | ____ | ____ |
| Orders to provide information | ____ | ____ |

By Member State and type of illegal content: ____

#### 2. Notices from users and third parties (Art 16)

| | Count |
|---|---|
| Notices received | {1.1:total} |
| — filed without signing in (public form) | {1.1:anonymous} |
| — filed by registered users | {1.1:signed_in} |
| Filed by trusted flaggers | 0 — none designated |

**By alleged type**

| Type | Count |
|---|---|
| Illegal content | {1.2:ILLEGAL_CONTENT} |
| Scam or fraud | {1.2:SCAM_OR_FRAUD} |
| Spam | {1.2:SPAM} |
| Harassment or hate | {1.2:HARASSMENT_OR_HATE} |
| Misleading listing | {1.2:MISLEADING_LISTING} |
| Intellectual property | {1.2:INTELLECTUAL_PROPERTY} |
| Personal data | {1.2:PERSONAL_DATA} |
| Other | {1.2:OTHER} |

**By kind of content:** listing {1.3:LISTING}, exchange message
{1.3:MESSAGE}, exchange conversation {1.3:THREAD}, direct message
{1.3:DIRECT_MESSAGE}, channel post {1.3:CHANNEL_POST}, profile
{1.3:PROFILE}, account {1.3:ACCOUNT}.

**Handling:** decided {1.5:notices_decided}; median time to decision
{1.5:median_hours_to_decision} h; 90th percentile
{1.5:p90_hours_to_decision} h; undecided at period end
{1.6:undecided_at_period_end}.

#### 3. Own-initiative moderation and automated means

| | Count |
|---|---|
| Decisions on a notice | {2.2:on_notice} |
| Decisions on own initiative | {2.2:own_initiative} |
| Decisions taken by a person | {2.3:human} |
| Automated measures | {2.3:automated} |

**Measures by type:** no action {2.1:NONE}; content removed
{2.1:CONTENT_REMOVED}; temporarily hidden automatically
{2.1:CONTENT_AUTO_HIDDEN}; content restored {2.1:CONTENT_RESTORED};
channel ban {2.1:CHANNEL_BANNED}; channel ban lifted {2.1:CHANNEL_BAN_LIFTED}; account
suspended {2.1:ACCOUNT_SUSPENDED}; account closed {2.1:ACCOUNT_TERMINATED};
access to an account restored {2.1:ACCOUNT_SUSPENSION_LIFTED}.

**Automated means.** The only automated measure temporarily hides a channel
post once three different users from verified farms have reported it. The hide
is provisional and is reviewed by a person. Every other decision is taken by a
person. The moderator is the provider's managing director / owner — one person (owner ruling 2026-12-21, OD35). Moderator training and support: ____

#### 4. Statements of reasons (Art 17)

{3.1:delivered_by_period_end} of {3.1:queued} statements of reasons were
delivered; {3.1:undelivered_at_period_end} were undelivered at period end;
median time to delivery {3.2:median_hours_to_delivery} h.

#### 5. Internal complaints (Art 20)

____ (If the provider is a micro or small enterprise, Art 20 does not apply and
no complaint system has been built. Say so explicitly.)

---

## Notes for whoever fills it in (remove before publishing)

- 2.2 and 2.3 are two different cuts of the same decisions, not one
  partition. An automated hide links the most recent of its notices
  (`channel-auto-hide.ts`), so it counts as `on_notice` in 2.2 **and**
  `automated` in 2.3.
- A missing `{1.2:…}` row in the SQL output means zero — the query only returns
  categories that occurred. Write `0`.
- Section 3.3 of the SQL lists decisions with no statement of reasons. It is
  NOT published; it is a check for the owner. A `CONTENT_REMOVED`,
  `ACCOUNT_SUSPENDED` or `ACCOUNT_TERMINATED` row there means an Art 17
  statement may be owed.
- Check 0.1 must print `true`. If it prints `false`, every count is zero
  because RLS hid the rows, not because nothing happened.
