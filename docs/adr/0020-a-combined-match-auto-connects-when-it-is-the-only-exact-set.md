# A Combined Match auto-connects when it is the only exact set

_Status: accepted (2026-11-30), from the #872 spec and its ticket #881. Builds on the
Combined Match (#875) and on [ADR-0019](0019-a-platform-matches-the-receipts-sold-through-it.md).
Leaves [ADR-0008](0008-remainder-auto-connect-is-same-day-only.md) unchanged._

A User often pays several Files with one bank line: an Amazon order split across marketplace
sellers, an AliExpress basket from three sellers, two receipts from one supplier paid in one
transfer. FiBuKI proposes such a set as one **Combined Match**. On a real self-host account,
14 bank lines from May to December 2025 were each paid for two or three receipts, and every
set added up to the cent. A User should not have to click any of them.

## The rule

A Combined Match connects by itself when all five hold:

1. the sum is cent-exact;
2. every File is dated from 7 days before to 3 days after the Transaction;
3. it is the only set for that Transaction that adds up, whatever the other one scores (a
   set the User rejected no longer counts);
4. no File in it is wanted as much by another Transaction holding nothing: a single-File
   Match at or above the set's Confidence, or a Combined Match of that Transaction holding
   the File at or above it;
5. its Confidence clears the auto threshold.

The ordinary auto-connect gates also apply: the Transaction holds nothing yet, it is not over
quota, and the Transaction and every File are dated in the open stretch
([ADR-0018](0018-fiscal-years-tracked-closed-and-open-stretches.md)). Fail any of them and
the set stays a suggestion.

The Confidence scores the set as one File. The exact sum scores like an exact amount, and
the set is dated by its latest File. It counts a Partner Score when every File's Partner, or
its Platform, matches the Transaction's payee. A Receipt and the invoice it pays count as one
document, and it agrees when either of them does. An Amazon order of two sellers' receipts,
dated the day before its `AMZN Mktp DE` line, scores the exact amount, the date and the
Platform: it connects.

Its File Connections carry the auto-connect origin, the reason `combined_exact` and one
shared set id. Each is an ordinary File Connection: unlinking one File removes that File
Connection only, and the others keep their set id.

## Why eager

The account owner's direction: recent matching features were tentative and left too much as
suggestions. A set that adds up to the cent, sits within a few days of its bank line and is
the only set that does, is not a guess. Each rule takes away one way it could be:

- **Cent-exact.** Several amounts that add up exactly to a bank line by accident are rare. A
  set that is only close is out of scope.
- **The date.** A card payment books one to three days after the receipt prints, and a
  marketplace order can bill its sellers over a few days. The window allows that and little
  more. The 30-day window for proposing a set is far too wide for connecting one.
- **The only set.** Two sets that both add up are two answers. FiBuKI does not choose
  between them. A set below the suggestion threshold still counts as a rival here: it adds
  up, so the arithmetic alone does not settle the line.
- **No rival Transaction.** Two equal Amazon lines can both take the same Files. As with the
  tie rule for one File, neither gets them by itself.
- **The threshold.** The same bar as any auto-connect. Without the Partner or Platform
  agreeing on every File, an exact set the day before scores below it and stays a suggestion.

## The Remainder path is unchanged

ADR-0008 lets a further File connect to a Transaction that already holds one, scored against
the Remainder, only on same-day evidence. That rule stands. A Combined Match is formed only
for a Transaction that holds no File yet. Once any File is on a Transaction, by hand or by
this rule, further Files take the Remainder path and its same-day rule. The two paths never
judge the same Transaction at the same time.

The window here is wider than ADR-0008's "same day". The two decide different things.
ADR-0008 judges one more File against a line already partly explained, with nothing that
checks the whole. Here, every File of the set together must add up to the line to the cent,
and no other set may. That is stronger evidence than one File's date.

## Considered options

- **Leave every Combined Match a suggestion (#875's state).** Rejected: the 14 measured lines
  would all need a click, which is the work FiBuKI exists to remove.
- **Same day only, as ADR-0008.** Rejected: marketplace sellers bill on different days, and
  the bank books a day or more later. It would refuse most of the real cases.
- **Pick the best of several sets.** Rejected: two exact sets are two answers, and a wrong
  set connects several wrong Files at once.

## Consequences

- The upload trigger judges, for a File still unconnected after its own matching, the
  Transactions it could complete a set for. Partner matching judges a Partner's lines that
  hold nothing, so a bank line imported after its Files connects too.
- The set connects all or nothing. When one File is refused, for example because another run
  connected it first, every File of the set stays unconnected.
- `combined_exact` makes the class findable. A wrong set can be unlinked File by File, and a
  rejected set (#879) is never proposed again.
- Rule 4 reads a File's stored single-File suggestions. A File whose stored suggestions are
  stale can be wrongly in or out until it is scored again, as with the Combined Match's
  exclusion of Files an exact Match wants elsewhere.
- The replay judges each Transaction's Combined Match as if its Files had just arrived, and
  counts how many lines with several hand-connected Files connect the owner's set.
