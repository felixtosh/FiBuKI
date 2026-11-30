# FiBuKI

Pre-accounting for Austrian one-person businesses (EPUs): turn the pile of Files (Belege)
and bank lines into something a Tax Advisor can book without cleaning it up first.
This glossary is the project's ubiquitous language — issues, tests, UI text and code
should use these words and avoid the listed synonyms.

Some entries describe code that is still landing. The § 11 classifier
(`classifyDocumentType.ts`), Documentation State (`documentationState.ts`) and the single
rejection list (`dismissSuggestionOps.ts`) arrive with their lanes — see the map,
"One trunk: land the fork on main and retire the fork" (#93). The vocabulary lands first
on purpose: every lane review is written in it.

Scope note: this file is a glossary, not a spec. Positioning lives in
[`docs/who-is-this-for.md`](docs/who-is-this-for.md), the rebuild plan in
[`docs/rewrite-goals.md`](docs/rewrite-goals.md), decisions in [`docs/adr/`](docs/adr/).

## How to read an entry

Every concept has a name in both languages, chosen by
[ADR-0007](docs/adr/0007-english-names-german-meaning.md). The headword is the name used
in code, issues, tests and English UI text. The lines under it say what German does:

- `_Deutsch_: Vorschlag` — the word German UI text and the message catalogue use. Nothing more.
- `_Deutsch (defining)_: Zahlungsbeleg` — the German word draws the concept's boundary,
  because Austrian law or practice already has one. The English headword names that
  Austrian concept and nothing wider.
- `_English_: none, cite verbatim` — a proper noun or a law citation. Never translated, in
  any locale; quoted once in English prose, not folded into it.
- `_Also printed as_:` — the words a document may print for this concept. The Extraction
  must read every one of them; an unlisted synonym is a field that silently fails.
- `_Avoid (de)_:` — German words that name a *different* concept. The English `_Avoid_`
  carries style synonyms too; the German list is only for legal near-misses.

## People

**User**:
The Austrian EPU or freelancer whose books these are. Owns every record in the system;
all data is scoped to one user.
_Deutsch_: Benutzer
_Avoid_: customer, client, account holder
_Avoid (de)_: Kunde, Mandant (that is what the User is to their Tax Advisor)

**Tax Advisor**:
The user's Steuerberater, the profession regulated by the WTBG. Invited read-only, never
charged, and never a tenant of their own — a gatekeeper we must satisfy, not a buyer we
sell to.
_Deutsch (defining)_: Steuerberater
_Avoid_: accountant, bookkeeper, advisor bare, Kanzlei user
_Avoid (de)_: Buchhalter (a different profession), Kanzlei (the firm, not the person),
Wirtschaftsprüfer

**Partner**:
A business the user transacts with, as that user knows it — one record per user, holding
the IBANs, VAT ID, domains and learned patterns that identify it. On a File, the Partner
is always the business that **did the work** (the Leistungserbringer), never the business
that happened to write the document. See
[ADR-0003](docs/adr/0003-partner-is-the-supplier.md). On a Transaction, the Partner is the
**payee**: the business the money went to, as the bank line identifies it. It may differ
from the Partners of its Files (a marketplace charge for several sellers, an Uber ride).
A File's Partner never overwrites a Transaction's; it fills an empty one only when every
File on the Transaction names it. See
[ADR-0011](docs/adr/0011-a-transactions-partner-is-the-payee.md).
_Deutsch_: Partner
_Avoid_: vendor, supplier, merchant, counterparty, contact
_Avoid (de)_: Lieferant (a Partner may be a customer), Kunde, Kontakt

**Global Partner**:
The cross-user record a Partner may link to, built from what many users contributed.
Suggests identifying data; never owns a user's decisions.
_Deutsch_: Globaler Partner
_Avoid_: master partner, global vendor

**Merge**:
Folding one Partner into another because they are the same business. The survivor keeps
the values it has, fills its empty ones from the loser, takes the loser's name as an
alias, and takes over what pointed at the loser. What an issued Invoice froze at issue
time stays frozen. One way: there is no unmerge.
_Deutsch_: Zusammenführen
_Avoid_: dedupe, combine, link partners
_Avoid (de)_: Verknüpfen, Duplikat entfernen

**Merged Partner**:
What a merge leaves behind: an inactive Partner that names its survivor, so an ID handed
out before the merge still resolves. Never a match candidate, never in the Partner list.
_Deutsch_: Zusammengeführter Partner
_Avoid_: deleted partner, ghost partner, alias record

## Money coming in

**Bank Account**:
An account Transactions arrive from — a bank account, a card account, a depot, or a Cash
Box. Every Transaction belongs to exactly one.
_Deutsch_: Bankkonto
_Avoid_: source, account bare, bank, connection, feed. (Stored as `sources`; the rename is
deferred, as in [ADR-0001](docs/adr/0001-receipt-means-section-11-only.md).)
_Avoid (de)_: Konto bare (a Tax Advisor's Konto is a Sachkonto), Quelle, Bankverbindung
(the IBAN details, not the account)

**No longer in use**:
A Bank Account that holds at least one Transaction, whose latest Transaction is dated on
or before Closed Through, and that has no bank connection. Derived on every read, never
stored and never set by hand: moving Closed Through back makes it in use again. It stays
readable and can still be picked; lists and pickers show it after the ones in use.
_Deutsch_: Nicht mehr in Verwendung
_Avoid_: archived, inactive (`isActive` is another thing), closed account

**Cash Box**:
A Bank Account with no bank behind it, for costs the User pays in cash. It has a name and
a currency only: no IBAN, no card, no bank connection, and no balance, because FiBuKI
cannot know what is in the box. Stored kind `cash`.
_Deutsch_: Kassa
_Avoid_: cash account
_Avoid (de)_: Kassabuch (the legal cash book with a running balance and daily totals,
which FiBuKI does not keep)

**Transaction**:
One booked line from a Bank Account: date, amount in cents with a normalised sign
(negative = money out), booking text, counterparty text. The bank's words, kept as
imported; a Cash Payment's text is the User's own.
_Deutsch_: Transaktion
_Avoid_: booking, entry, payment, line item
_Avoid (de)_: Umsatz (turnover, to a Tax Advisor), Buchung (the Tax Advisor's act),
Zahlung

**Cash Payment**:
A Transaction on a Cash Box that the User added by hand, one at a time, in their own
words rather than a bank's. It has no Import behind it and is never deduplicated, so two
identical payments on one day are two Transactions. Everywhere else it is a Transaction
like any other: the matcher, the UVA and the BMD export read it as they read a bank row.
A row imported into a Cash Box from a CSV is not a Cash Payment. Because it is the User's
own entry, the User may correct or delete it, except in a period whose UVA is filed
([ADR-0017](docs/adr/0017-a-cash-payment-is-the-users-own-entry.md)).
_Deutsch_: Barzahlung
_Avoid_: cash transaction, manual transaction, cash entry
_Avoid (de)_: Kassabuchung, Barumsatz (cash takings from sales, the Registrierkasse's
subject)

**External Row Id**:
An importer's own id for one bank line, unique per Bank Account: the bank's transaction id
where there is one, or an id the importer derives from Bank Account, date, amount and the
line's position among identical lines of that day, leaving the booking text out because
text recognition on scanned statements is not stable between runs. An Import skips a row
whose id the Bank Account already stores, whatever the import job, so a retried or resumed
Import never writes a line twice. Against stored rows without an id, the duplicate check on
date, amount and reference stays a backstop that counts: within one call, N such stored
lines hold back at most N rows with an id. A row without one goes through that duplicate
check unchanged. Within one Bank Account, send ids on all lines or on none. An id the CSV
Import reads from the Reference / Transaction ID column is weaker: it skips a row only when
the stored line also has the same date and amount, since a reference unique within one file
can repeat in next month's; otherwise the row is written without the id. The store holds
the rule too: a Transaction with an id is created under a document id derived from Bank
Account and id, so of two Imports running at once only one writes the line and the other
counts it as a duplicate. One case is left to the check before writing: when that document
is held by a row that lost the id in an import remap or was moved to another Bank Account,
the new row gets a random id, and two Imports at once can both write it. A line deleted
and imported again is the same Transaction document as before: its edit history and receipt
searches go with the delete, but what the User recorded against it on other documents (a
File's Rejection, a Partner's or No-document Category's manual removal) still applies.
Trimmed and case-sensitive; an empty one is none. FiBuKI never derives one and never
backfills stored rows. The finAPI and TrueLayer syncs fill it from the provider's
transaction id. The CSV Import fills it from the column mapped as Reference / Transaction
ID, but only when that column has a value on every line and no value twice: a mandate
reference or SEPA's NOTPROVIDED repeats, and as ids they would skip real lines, so such a
file carries no ids.
_Deutsch_: Externe Zeilen-ID
_Avoid_: idempotency key, dedupe hash (the date, amount and reference check), transaction id
bare

**Import**:
One batch of Transactions taken in at once, from a CSV or a connector, retaining the raw
columns so a parse can be re-read later.
_Deutsch_: Import
_Avoid_: upload, sync (a **Sync** is the mailbox side)
_Avoid (de)_: Upload, Synchronisierung

## Fiscal Years

Three settings per User, each with the month as its unit, split time into three stretches,
always in the order Untracked, Closed, open, with no gaps
([ADR-0018](docs/adr/0018-fiscal-years-tracked-closed-and-open-stretches.md)). Every change
of any of the three is recorded: who, when, old value, new value.

**Fiscal Year**:
Twelve months starting in the User's fiscal year start month (January unless the User
chose another). Named by its first year, `2024`, or by both years when it does not start in
January, `2024/25`. It only groups months; the stretches are set by month.
_Deutsch_: Geschäftsjahr
_Avoid_: financial year, tax year, period (a **period** is a UVA month or quarter)
_Avoid (de)_: Veranlagungsjahr, Kalenderjahr (unless it starts in January), Zeitraum

**Tracked From**:
The first month FiBuKI holds data for. By default the first month of the current Fiscal
Year, or for a User who already held older data, the first month of the Fiscal Year
holding the earliest of it; the default is stored on first use, so it never moves on its
own. It can move later only over months that hold no Transactions or Files, and never past
the current month.
_Deutsch_: Geführt ab
_Avoid_: start date, import from

**Closed Through**:
The last month of the Closed stretch, or none. Set by the User, never by a filing or an
Import; moved back to make a correction and forward again afterwards.
_Deutsch_: Abgeschlossen bis
_Avoid_: Closing Date, lock date, filed through

**Closed stretch**:
The months from Tracked From through Closed Through, usually years whose tax return is
filed. Its records are kept and readable, and new ones can still be imported into it, but
a change or a delete of a Transaction or a File dated in it is refused, naming Closed Through.
A File Connection is locked when its Transaction is dated in it; the File's date does not
lock a connection. Separate
from a filed UVA period: marking a UVA filed closes nothing.
_Deutsch_: Abgeschlossener Zeitraum
_Avoid_: closed period (a **period** is a UVA month or quarter), archive, locked year

**Untracked**:
Before Tracked From. An Import skips a row dated there and counts it per Fiscal Year; no
Import moves Tracked From. A File is never skipped, because its date is known only after
the Extraction.
_Deutsch_: Nicht geführt
_Avoid_: ignored, excluded, out of range

## Evidence coming in

**File**:
Something the user received or uploaded. The unit that gets extracted, classified and
matched. One word for one thing: a File whose Document Type is `other`, or whose
Extraction failed, is still a File.
_Deutsch_: Beleg
_Avoid_: document, receipt, attachment, Beleg (in code and English UI text). The single
exception is **Document Type**, where "document" names the File itself; the word appears
nowhere else in that sense. **Documentation State** is unrelated — see its entry.
_Avoid (de)_: Datei, Dokument, Anhang, Rechnung (a File need not be one)

**Purge**:
Destroying a deleted File for good: the document and its stored bytes are gone, and only
the keys that stop it being imported again survive. Deleting a File hides it and can be
undone; purging is the only act in the system that cannot.
_Deutsch_: Endgültig löschen
_Avoid_: hard delete, permanent delete, wipe

**Split**:
Turning one File that holds several separately issued invoices or Receipts into one File
per invoice or Receipt, by page range. Each part holds its pages unedited and is
extracted, classified and Partner-matched from scratch. It is connected to every
Transaction the original was connected to, and the original is deleted, never Purged, so
the retained document survives. The original cannot be restored while any of its parts
exists. The Extraction may suggest a Split; FiBuKI never splits on its own, and a File the
User ruled not to be several documents is not suggested again.
_Deutsch_: Aufteilen
_Avoid_: bundle (prose only, never a domain term), separate, divide, unmerge

**Document Type**:
How a File stands under § 11 UStG: `invoice`, `receipt`, `other`, or `unknown`. Decides
whether the File can carry an input VAT (Vorsteuer) deduction. `invoice` means
§ 11-sufficient, whatever the document calls itself; `receipt` is proof of spend that is
not. It is not what the document *is*: a **Receipt** that prints every § 11 element has
Document Type `invoice` ([ADR-0012](docs/adr/0012-a-receipt-counts-once-with-the-invoice-it-pays.md)). A reverse-charge document
is an invoice; so is a simplified invoice (Kleinbetragsrechnung, § 11 Abs 6).
**Derived, never hand-set**: the § 11 classifier is its only writer, and it re-decides on
every classification. The user's one lever is `isNotInvoice`, a stored flag that is an
*input* to that classifier rather than a rival field — it reaches `other` and nothing
else. A user can say "this is not a financial document", which they know better than the
classifier does; they cannot declare a document § 11-complete, because that judgement is
what the tool is for and a wrong one becomes a wrong input VAT claim in their own name.
_Deutsch (defining)_: Belegart — Rechnung, Zahlungsbeleg, Sonstiges, Nicht bestimmt
_Avoid_: kind, category (a **Category** is the booking category), eligibility (what a
type *means* for input VAT, not what the File is)
_Avoid (de)_: Dokumenttyp, Dateityp

**Receipt**:
A File that confirms a payment was made; an invoice states what is owed. GitHub and
Stripe send both for one charge, and a card terminal prints one beside the restaurant's
Rechnung. Most Receipts are not § 11 invoices and have Document Type `receipt`, which
never carries an input VAT deduction; one that prints every § 11 element has Document
Type `invoice`. A Receipt beside the invoice it pays is linked to it by a **Receipt Link**.
"Receipt" is never the everyday word for an incoming document; that word is **File**.
See [ADR-0001](docs/adr/0001-receipt-means-section-11-only.md) and
[ADR-0012](docs/adr/0012-a-receipt-counts-once-with-the-invoice-it-pays.md).
_Deutsch (defining)_: Zahlungsbeleg
_Also printed as_: Quittung, Zahlungsbestätigung, Kontoauszug, Kreditkartenbeleg,
Kassabon (only when the § 11 Abs 6 elements are missing)
_Avoid_: receipt as a synonym for Beleg, voucher, proof of purchase
_Avoid (de)_: Kassenbeleg (a Registrierkasse receipt up to 400 EUR with a VAT rate is
usually a simplified invoice, so an *invoice*), Beleg (the wider set), Rechnung

**§ 11 Element**:
One of the nine things § 11 UStG requires an invoice to print (issue date, supplier name
and address, description, VAT rate (Steuersatz), invoice number, supplier VAT ID (UID),
recipient, recipient VAT ID). Their absence is what demotes a document to a Receipt.
_Deutsch (defining)_: Rechnungsmerkmal
_Avoid_: required field, invoice attribute
_Avoid (de)_: Pflichtangabe (any legally required statement, wider than § 11), Merkmal bare

**Invoice**:
A § 11 document the User issues to a Partner, numbered once issued. Until it is paid
(its File connected to a Transaction) the User may edit it or take it back to a draft,
which keeps its number; once paid it is locked, and changing it means unlinking the
payment first or issuing an **Invoice Correction** — see
[ADR-0015](docs/adr/0015-an-invoice-is-locked-once-paid.md). An
invoice the User *receives* is a File with Document Type `invoice`, not an Invoice.
_Deutsch (defining)_: Ausgangsrechnung
_Also printed as_: Rechnung, Honorarnote, Faktura, Invoice
_Avoid_: bill, outgoing document
_Avoid (de)_: Eingangsrechnung (that is a File), Rechnung bare when the direction matters

**Invoice Correction**:
A document that reduces or cancels an earlier Invoice by referencing its number and
carrying the negative amounts; the original is never edited. Under § 11 it is itself an
invoice, so an incoming one is a File with Document Type `invoice`. A full cancellation is
a correction over the whole amount, not a second concept; **Cancel** is the act that
issues one. The re-issued document with the corrected figures is simply a new Invoice.
It is linked to the File it corrects, and through that File's File Connection to the
Transaction that paid it. It reverses only what that original claimed or owed, and a
correction without its original cannot be filed — see
[ADR-0010](docs/adr/0010-an-invoice-correction-is-filed-only-with-its-original.md).
_Deutsch (defining)_: Rechnungskorrektur
_Also printed as_: Stornorechnung, Storno, Korrekturrechnung, Gutschrift, Credit Note
(a Gutschrift that references an invoice and carries the opposite sign)
_Avoid_: credit note, refund, reversal, void
_Avoid (de)_: Gutschrift in our own UI text (that is a **Self-billed Invoice**), Stornobeleg
(the cash-register term), Rechnungsänderung (implies editing)

**Self-billed Invoice**:
An Invoice written by the *recipient* of the supply in the supplier's name, which § 11
Abs 7 UStG treats as the supplier's invoice. For the User it is an incoming File that is
their own outgoing invoice — a platform payout statement is the common case — so it is
revenue, not a reduced expense. Told from an Invoice Correction first by the absence of a
referenced invoice number, then by the sign (ADR-0010).
_Deutsch (defining)_: Gutschrift (§ 11 Abs 7)
_Also printed as_: Gutschrift, Abrechnung, Auszahlung, Self-billing invoice
_Avoid_: credit note, payout
_Avoid (de)_: Rechnungskorrektur (that is the other Gutschrift), Gutschein

**Dunning Letter**:
A document demanding payment of an Invoice already due. It states no new supply, so it
is never an invoice and carries no VAT (Mahnspesen and Verzugszinsen are outside VAT).
Incoming, it is a File with Document Type `other` that the Extraction must not read as a
**Copy** of the invoice it names; outgoing, what the User would send for their own
overdue Invoice.
_Deutsch (defining)_: Mahnung
_Also printed as_: Zahlungserinnerung, 1. Mahnung, 2. Mahnung, letzte Mahnung,
Mahnschreiben, Zahlungsaufforderung
_Avoid_: payment reminder as the concept (a Zahlungserinnerung is its first stage),
overdue notice, collection letter
_Avoid (de)_: Inkasso (third-party collection), Mahnspesen (a fee it may carry), Rechnung

**Offer**:
A document proposing a supply at a price before anything is owed, in either direction:
the User's own offer to a customer, or a supplier's to the User. An Offer the recipient
signed or otherwise accepted is a **signed Offer**, the point from which an invoice is
expected. It states no supply that happened, so it is never an invoice and never a
Match: a File with Document Type `other` that sits only in its **Deal**. See
[ADR-0014](docs/adr/0014-a-deal-is-one-business-case.md).
_Deutsch (defining)_: Angebot (signed: angenommenes Angebot)
_Also printed as_: Angebot, Kostenvoranschlag, Offert, Quote, Proposal
_Avoid_: quote, estimate, proposal as our own words
_Avoid (de)_: Auftragsbestätigung for a signed Offer (that is an **Order Confirmation**),
Rechnung

**Order Confirmation**:
A supplier's or marketplace's confirmation that an order was accepted, before or beside
the invoice for it. It states what will be owed, not what is, so it is never an invoice
and never a Match: a File with Document Type `other` that sits only in its **Deal**,
where it says an invoice is expected. See
[ADR-0014](docs/adr/0014-a-deal-is-one-business-case.md).
_Deutsch (defining)_: Auftragsbestätigung
_Also printed as_: Auftragsbestätigung, Bestellbestätigung, Order Confirmation, Your
order
_Avoid_: order receipt (a **Receipt** confirms a payment), purchase order (what the buyer
sends)
_Avoid (de)_: Bestellung (the buyer's act), Rechnung

**Invoicing Agent**:
A business that writes a File in the name of another, as § 11 Abs 2 UStG permits (Uber
Austria GmbH for a taxi operator). Recorded on the Extraction as
`extractedInvoicingAgent`, UID and all — one fixed name, so it cannot drift into the
additional-fields bag under a label the model invents per run. Never a Partner, never
part of an input VAT trail. When it is a **Platform**, it may be matched against the
Transaction's payee ([ADR-0019](docs/adr/0019-a-platform-matches-the-receipts-sold-through-it.md)).
_Deutsch (defining)_: Abrechnender Dritter (§ 11 Abs 2)
_Avoid_: issuer platform, service provider, billing partner
_Avoid (de)_: Rechnungsaussteller (every issuer, including the Partner), Plattform

**Platform**:
A business that collects a payment on behalf of the Partner that did the work: a
marketplace (Amazon, AliExpress), a ride-hailing service (Uber, Bolt), a travel agency
(eDreams/Opodo). Never a File's Partner; it may be a Transaction's payee. FiBuKI knows a
built-in list, each with the bank-line patterns that make it a payee. A File has a
Platform when the Platform is its Invoicing Agent, its issuer or its sender, when its text
prints a phrase saying the sale went through it ("Bestellt über Amazon", Amazon's
marketplace footer `amazon.de/contact-us`), or as a **Learned Pattern**; a bare mention of
the name does not count: its Partner's Files were
connected to that Platform's charges at least twice by what a User or agent directed. When
the File's Platform is the Transaction's payee, the Match scores the Match Source
"Platform". See
[ADR-0019](docs/adr/0019-a-platform-matches-the-receipts-sold-through-it.md).
_Deutsch_: Plattform
_Avoid_: marketplace (too narrow), intermediary, Invoicing Agent (that writes the document)
_Avoid (de)_: Vermittler, Marktplatz

**Extraction**:
The structured facts read off a File — entities, dates, amounts, line items, rate groups
— together with how they were obtained. One File has one current Extraction.
_Deutsch_: Extraktion
_Avoid_: parse, OCR result, AI output
_Avoid (de)_: OCR, KI-Ergebnis, Erkennung, Erfassung (manual entry at the Tax Advisor's desk)

**Extraction Service**:
What performs an Extraction end to end: takes a File's bytes, decides whether it is a
financial document, and returns its transcription. Gemini is the built-in one; a deployment
may configure an external one instead. FiBuKI applies its own rules to whatever the service
returns. Every Extraction records which service produced it (#161).
_Deutsch_: Extraktionsdienst
_Avoid_: plugin, extractor, OCR backend, parser
Pre-OCR'd text from a document management system is not an input to it. If that case
returns, it is an ingestion question.

**Hand Correction**:
A User's change to an Extraction's figures, its currency, its direction, or the Due Date
or Debit Date, recorded on the File so a re-extraction does not discard it: a re-
extraction of a File carrying one is refused as a whole unless it is forced. Made in the
File detail panel or through the MCP correction tool, which take the same fields. Facts
given with an upload (date, amount, currency, VAT) are recorded the same way; until the
first reading of that File lands, its Extraction fills only the fields they leave empty
instead of being refused. Changing the counterparty's name, VAT id, IBAN or address is not
recorded. One that moves the amount, the currency, the date, the Due Date, the Debit Date,
or the counterparty's name, VAT id or IBAN re-scores the File's suggestions; none connects
or disconnects a Transaction, a Receipt Link's paired File included: after one, the pair
check only suggests. The identity sweep keeps a direction set by hand. Marking the File
not an invoice clears the figures and the record with them, so un-marking it re-extracts
it freely.
_Deutsch_: von Hand geändert
_Avoid_: correction (that is the **Invoice Correction**), override, edit
_Avoid (de)_: Korrektur, Rechnungskorrektur (both name the **Invoice Correction**)

**Booking Account**:
The account a File's or a Transaction's amount is booked to: its number and name in the
Austrian chart, its numbers in other charts, whether it is a fixed asset or a low-value
asset, and where the value came from (another bookkeeping tool, or a person). An item
carries a list of them, one per Rate Group when the groups went to different accounts.
It sits beside the Extraction, not in it: a re-extraction never touches it, and setting
it is not a Hand Correction (#785).
_Deutsch_: Sachkonto
_Avoid_: category (that is the no-receipt category), account bare (that is a **Bank
Account**), ledger
_Avoid (de)_: Konto bare, Kategorie

**Line Item**:
One priced row transcribed from a File's body.
_Deutsch_: Position (the word English avoids is the one German requires)
_Avoid_: position, row, item
_Avoid (de)_: Zeile, Artikel

**Rate Group**:
One row of the VAT summary block the document itself prints (rate, net, VAT, gross). Read
off the document, never derived from Line Items.
_Deutsch_: Steuersatzzeile
_Also printed as_: MwSt.-Aufstellung, USt-Zusammenfassung, Steuersätze
_Avoid_: VAT breakdown, tax group, summary row
_Avoid (de)_: USt-Aufschlüsselung, Steuergruppe
When the page prints no block, an RKSV Code whose buckets add up to the document total to
the cent stands in for it: the till's own block in machine form (#540). An amount in Null or
Besonders counts only when the Document VAT Total decides its rate: exactly one way of giving
those buckets a rate must reproduce the printed VAT to the cent (#166). Every stored set of
Rate Groups records its source, the printed block or the RKSV Code. When the page prints a
block and the code disagrees with it at 20, 10 or 13 %, the printed block is kept and the File
is flagged for review.

**Document VAT Total**:
The VAT amount a document prints once, for the whole document ("davon 20% USt 11,25",
"Tax 11,25"). Transcribed, never computed. When no rate is printed, the one known rate
that reproduces it to the cent is the document's rate, and the Line Items get that rate.
_Deutsch_: ausgewiesene Umsatzsteuer
_Also printed as_: MwSt., USt., Tax, Sales Tax, GST, IVA, TVA, BTW, inkl. MwSt.
_Avoid_: tax total, VAT sum
_Avoid (de)_: Steuersumme

**RKSV Code**:
The signed QR code an Austrian registered till prints on every receipt (`_R1-AT…`): till
id, receipt number, timestamp and the gross turnover at each of the five rate buckets.
Normal is 20 %, Ermäßigt-1 10 %, Ermäßigt-2 13 %. Null is not 0 % VAT: it collects exempt
sales, margin-scheme sales, payments against an invoice and any rate the others do not list.
Besonders holds both 19 % and, since 1 July 2026, the 4.9 % on basic foods. Neither Null nor
Besonders determines VAT on its own, and a cancellation or training receipt (its turnover
counter says so) is not a sale. A training receipt is marked not an invoice; a cancellation
receipt stays, since it can be the paper for a refund.
_Deutsch_: RKSV-Code (cite verbatim)
_Avoid_: receipt QR, till code

**Payment Code**:
A QR code that carries a credit transfer: the EPC GiroCode (`BCD`) or the Swiss QR-bill
(`SPC`). Its IBAN fills a missing issuer IBAN only when it passes its checksum; its amount
is a designated payable amount.
_Deutsch_: Zahlungscode
_Also printed as_: GiroCode, EPC-QR, Bezahlcode, QR-Rechnung
_Avoid_: payment QR

**Due Date**:
The date by which the User must pay an invoice. A deadline, not a payment date, and not
the date the money moved. Chosen from the domain, not from the sample: one issuer's
"Zahlungstermin" is a synonym, not the term. A booking on the Due Date or up to three days
after it (a Due Date on a weekend is paid the next banking day) scores as the same day,
and outranks the delay a billing cycle learned, but not its rule that a booking on a
neighbouring period's expected day is that period's charge (the same holds for a Debit
Date). Where the booking lands on it, the billing cycle
learns its payment term from the date the File states rather than from the booking (#618).
_Deutsch (defining)_: Fälligkeitsdatum
_Also printed as_: Zahlungstermin, fällig am, zahlbar bis, Zahlbar ohne Abzug bis
_Avoid_: payment date, payment term, deadline bare
_Avoid (de)_: Zahlungsziel (the *period*, "14 Tage", not a date — read as a date it
yields 1970 or today), Zahldatum, Valuta

**Debit Date**:
The date a Partner states it will collect under a SEPA mandate. An obligation on the
Partner, where a Due Date is an obligation on the User; they coincide on many invoices and
diverge on others, so they are two terms. A booking on the Debit Date or up to three days
after it (the next banking day) scores as the same day, as on a Due Date; stronger Match
evidence than a Due Date only on a direct debit, where it is near-proof (#136). Where a
File states both, the billing cycle learns the payment term from the Debit Date (#618).
_Deutsch (defining)_: Einzugsdatum
_Also printed as_: wird … eingezogen, Abbuchung erfolgt am, Einzug am, Lastschrift am
_Avoid_: due date, collection date, direct-debit date
_Avoid (de)_: Fälligkeitsdatum, Buchungsdatum (the bank's date, on the Transaction)

**Transaction Type**:
The canonical kind of a bank line: direct debit, standing order, transfer or card.
Derived at Import from the bank's own wording ("SEPA-Lastschrift", "Einzugsermächtigung"
and "Direct Debit" are one type), and left empty when the Source prints none or a wording
nothing maps. Not a Category: it says how the money moved, never what it was for (#136).
_Deutsch (defining)_: Buchungsart
_Avoid_: bank category, payment method
_Avoid (de)_: Kategorie

## Connecting the two

**Match**:
A candidate pairing of one File with one Transaction, carrying a Confidence and the
reasons behind it. A Match is a proposal, not a fact.
_Deutsch_: Vorschlag
_Avoid_: link, hit, candidate
_Avoid (de)_: Treffer, Zuordnung (that is the **File Connection**)

**Combined Match**:
A Match between a set of two or more Files and one Transaction: unconnected Files on the
Transaction's side, dated from 30 days before to 7 days after it, whose payment totals add
up to its amount to the cent (a Receipt and the invoice it pays count once). A proposal,
like a Match, shown and accepted as one: accepting it creates one File Connection per File.
Proposed only for a Transaction that holds no File yet and that no single File matches
exactly; a Transaction already partly documented takes further Files through the
**Remainder**. A Rejection of one names the set and suppresses exactly that set: each of its
Files can still pair with the Transaction alone or in another set. It connects by itself when
it is the only set that adds up, every File is dated within 7 days before or 3 days after the
Transaction, no other Transaction wants its Files as much, and its Confidence clears the auto
threshold (ADR-0020); its File Connections then share a set id. An invoice and an **Invoice
Correction** linked to it, of the same Partner, form a Combined Match too when the invoice's
total less the correction's is the Transaction's amount, dated by the correction: the two were
settled in one charge (ADR-0010 rule 5). That one is never connected by itself.
_Deutsch_: Sammelvorschlag
_Avoid_: split match, multi-match, bundle, group
_Avoid (de)_: Sammelbuchung (that is the bank line), Sammelbeleg (one File holding several
documents)

**Match Source**:
One reason a Match scored: IBAN, VAT ID, website, email domain, name, learned pattern,
**Platform**, or manual. Evidence, not a channel.
_Deutsch_: Grund (Zuordnungsgrund when it must stand alone)
_Avoid_: signal, channel
_Avoid (de)_: Indiz, Kriterium, Quelle, Treffer

**Confidence**:
How strongly one pairing is evidenced, 0-100. Above the auto threshold a Match becomes a
File Connection by itself; above the suggestion threshold it is shown to the user.
**Never bare** — the codebase has four unrelated confidences, so always say which:
*match confidence* (File↔Transaction), *partner match confidence* (Partner↔Transaction,
a different scorer), *extraction confidence* (how sure the extractor is — worth little,
two contradictory Uber readings both reported 100), and a Global Partner's *data
confidence* (how much the crowdsourced record is trusted).
_Deutsch_: Sicherheit, never bare either — Zuordnungssicherheit, Partnersicherheit,
Extraktionssicherheit, Stammdatensicherheit
_Avoid_: probability, rating, accuracy, a bare "confidence"
_Avoid (de)_: Wahrscheinlichkeit, Genauigkeit, Konfidenz

**Score**:
One signal's contribution to a Confidence — the points an IBAN hit, a date hit or a name
hit is worth. Scores live in a breakdown and add up; the sum is the Confidence. A Score is
never the total.
_Deutsch_: Bewertung
_Avoid_: weight, points, confidence
_Avoid (de)_: Teilwert (§ 6 EStG, a tax term), Gewichtung, Punkte

**File Connection**:
An established pairing of a File and a Transaction — the record that says this document
documents this line.
_Deutsch_: Zuordnung
_Avoid_: match (that is the candidate), attachment, link
_Avoid (de)_: Verknüpfung, Anhang, Vorschlag

**Connection Origin**:
Who or what made a File Connection: a User's pick, an accepted suggestion, auto-connect, AI,
the agent, MCP, or an import (an import is a User's pick of a mail attachment). The rules
for a connect key on it, in one table: a User's pick of a rejected pair takes the Rejection
back, every other origin is refused it (the agent too, unless a human asked for that pair);
only a User's click in the app connects to an over-quota Transaction; what a User or agent
directed teaches the Partner everything a manual connect does, automation only the email
domain, so it never trains on its own guesses. A Copy and a deleted File refuse every
origin. Stored as `origin` on the File Connection; the older `connectionType` keeps the
label readers filter on, and its rename is deferred, as in ADR-0002.
_Deutsch_: Herkunft (Zuordnungsherkunft when it must stand alone)
_Avoid_: Match Source (that is evidence for a Score), channel, connection type
_Avoid (de)_: Grund, Quelle

**Coverage**:
How much of a Transaction its connected Files explain — their payment totals against the
bank line, as a ratio. A Receipt and the invoice it pays count once (**Receipt Link**). At or above the coverage tolerance the Transaction counts as
documented and stops taking auto-connections. A ratio and not a sum, because it has to
hold for a 12 EUR line and a 12 000 EUR line alike.
_Deutsch_: Deckung
_Avoid_: covered amount, matched amount, completeness, percentage matched
_Avoid (de)_: Abdeckung, Vollständigkeit

**Remainder**:
The part of a Transaction its connected Files do not yet explain: the bank line minus
what those Files come to. It is the figure both detail panels print
(the line used to be labelled "Difference"), and what a further candidate File is scored
against — a File that closes it is a Match on
the Remainder, never an amount mismatch against the full line. At or below zero the
Transaction is fully documented, and scoring goes back to the full amount. A Match scored
against a Remainder is a suggestion unless the documents are from the same day and no
undocumented Transaction wants the File as much — see
[ADR-0008](docs/adr/0008-remainder-auto-connect-is-same-day-only.md).
_Deutsch_: Restbetrag
_Avoid_: difference, open amount, balance, remaining amount, delta
_Avoid (de)_: Differenz, offener Betrag, Saldo

**Outstanding**:
The part of a File its connected Transactions do not yet pay: the File's total minus what
those payments come to. The File-side mirror of the **Remainder**, for one File paid by
several Transactions (instalments, a deposit and a final payment, a charge the bank
splits). Once a File has a payment connected and is still Outstanding, a further
Transaction is scored against the Outstanding amount, and a payment that closes it is a
Match, never an amount mismatch against the full total. Before any payment there is
nothing Outstanding; the first instalment is recognised only by what the File prints or
the bank line cites. A Match on the Outstanding amount is a suggestion unless the File
prints that instalment — see
[ADR-0013](docs/adr/0013-an-instalment-auto-connects-only-on-printed-evidence.md). The
UVA needs nothing from it: a partly paid File already claims the paid fraction, capped
at the whole.
_Deutsch_: Ausstehender Betrag (ausstehend)
_Avoid_: unpaid part, File Remainder, open amount, balance due
_Avoid (de)_: offener Teil, offener Betrag, Restbetrag (that is the **Remainder**),
Restschuld

**Instalment**:
One printed part of a File's total: a deposit, a part payment, a numbered instalment
("Rate 2/3") or one row of a payment schedule, with its amount and, where printed, its due
date. Read off the document by the Extraction, never computed from the total. Not an
instalment: a single due date for the full amount, a cash discount (Skonto) and its reduced
amount, and a schedule whose parts add up to more than the File's total (such as next
year's advance payments on an annual utility bill). Before any payment, a Transaction is
scored against the nearest printed Instalment; one paying exactly a printed Instalment may
connect itself, a payment of any other part stays a suggestion — see
[ADR-0013](docs/adr/0013-an-instalment-auto-connects-only-on-printed-evidence.md). Once
a payment is connected, the paid Instalments are the earliest printed ones that add up to
what is paid; a further payment is judged against the **Outstanding** amount or the nearest
unpaid Instalment, whichever fits better. A payment judged as a printed Instalment, or
closing the Outstanding amount of a File that prints them, is dated against that
Instalment's due date, not the File's date, and the File is matched around each printed
due date as well as its own. Equal payments compete only for the same due date.
_Deutsch_: Rate / Teilzahlung
_Avoid_: partial invoice, split, tranche
_Avoid (de)_: Teilrechnung (that is a document of its own), Tranche

**Rejection**:
The standing "this File and this Transaction do not belong together", whoever recorded it
— a click, an agent, an MCP call. Survives re-scoring and re-extraction; a rejected pair
is never proposed again. One list, one shape, one writer. A rejected **Combined Match** is
held on its Transaction as the set of File ids, and suppresses only that set.
_Deutsch_: Ablehnung (the act: ablehnen)
_Avoid_: dismissal, ignore, hide, snooze. (Stored as `dismissedTransactions` on the file;
the rename is deferred — see
[ADR-0002](docs/adr/0002-rejection-is-the-word.md).)
_Avoid (de)_: Ausblenden, Verwerfen, Ignorieren

**Unlink**:
Taking apart an established File Connection. A separate act from a Rejection: unlinking
may record one, but a link can also be undone without saying the pair was wrong.
_Deutsch_: Zuordnung lösen
_Avoid_: disconnect, remove, detach, reject
_Avoid (de)_: Entfernen, Löschen, Ablehnen

**Copy**:
A second File of a document FiBuKI already holds: the same invoice from the same issuer,
arriving again by another route, such as a mailbox Sync and a document system, or a
mailed copy of an invoice the User issued in FiBuKI. Different bytes, one document. A
Copy points at exactly one other File, its original, and documents nothing on its own:
it holds no File Connection and is never proposed as a Match, so the original alone
carries the Coverage, the input VAT and the BMD Export. It stays out of the queue while
its original is live; when the original is deleted, the Copy is an ordinary File again.
The system records a Copy only when no File Connection is lost by it, and suggests one
otherwise; every Copy can be undone, and undoing one is not a Rejection. A pair the User
ruled not a Copy is never suggested again. See
[ADR-0010](docs/adr/0010-a-copy-holds-no-file-connection.md). A Receipt for
the same charge as an invoice is not a Copy, even when it prints the invoice's number,
amount and day, and neither is a **Dunning Letter**: both are different documents.
_Deutsch_: Kopie
_Also printed as_: Duplikat, Kopie, Zweitschrift, Rechnungskopie
_Avoid_: duplicate (identical bytes, which are never stored a second time), second copy,
sibling
_Avoid (de)_: Duplikat, Zweitschrift as our own word (a second invoice the supplier
issues and marks as such; a Copy is often an unmarked second original)

**Receipt Link**:
The record that a Receipt pays a particular invoice, held on the Receipt and pointing at
the invoice's File, with who set it. One Receipt pays one invoice; an invoice may have
several Receipts. The system records it only when the Receipt cites the invoice's number
and the issuer agrees; same Partner, same day and a Receipt total at or above the
invoice's only suggest it. While both are live and connected to the same Transaction,
the pair counts as one document: the invoice's figures, its payment total raised to the
Receipt's when that is larger, the difference as Trinkgeld. With one of the pair
connected, the matcher connects the other to the same Transaction. A declined pair is
never suggested again. See
[ADR-0012](docs/adr/0012-a-receipt-counts-once-with-the-invoice-it-pays.md).
_Deutsch_: Zahlungsbeleg zur Rechnung
_Avoid_: payment confirmation, pairing, attachment, Copy
_Avoid (de)_: Zuordnung (that is the **File Connection**), Kopie

**Deal**:
The Files of one business case with one counterparty, from the **Offer** to the last
payment: Offers and signed Offers, **Order Confirmations**, invoices and Receipts. It may
span several invoices and several payments (a deposit and a final invoice are one
Deal). A Deal forms as soon as two Files share a key — a printed order number, or
one File citing another's invoice, order or Offer number — before any Transaction is
involved. Its Offers and Order Confirmations are never a Match; its invoices are scored
together against a Transaction, and while a known member is still unconnected a single
member does not connect itself on its own amount. A Deal says what is missing: a
signed Offer with no Invoice issued, an Order Confirmation or payment with no invoice
received, an invoice still Outstanding after its Due Date. Removing a member is a standing
ruling, like a **Rejection**; a member can be added by hand. A **Copy** is never a member,
its original is. See [ADR-0014](docs/adr/0014-a-deal-is-one-business-case.md).
_Deutsch_: Geschäftsfall
_Avoid_: bundle, group, order (an **Order Confirmation** is one member), project, business
case (in English, a justification for a project)
_Avoid (de)_: Sammelbeleg (one File holding several documents, which a **Split** takes
apart), Bestellung, Projekt, Vorgang, Geschäftsvorfall (a single booked transaction)

**Learned Pattern**:
A rule the system inferred from the user's own corrections, stored on a Partner and used
as evidence in later Matches. A learned **Platform** is the exception to "stored": it is
read from the User's File Connections each time, so an Unlink takes it back.
_Deutsch_: Gelerntes Muster
_Avoid_: rule, training data, heuristic
_Avoid (de)_: Regel

## Resolving a line

**Category**:
The booking category a Transaction is assigned, which is what the export ultimately
carries.
_Deutsch_: Kategorie
_Avoid_: account, tag, class
_Avoid (de)_: Konto, Sachkonto (what the Tax Advisor books it to, downstream of us), Tag

**No-document Category**:
How a Transaction that has no File is legitimately resolved — bank fees, interest,
internal transfers, payroll, taxes, private, compensation and public grants with no
service in return (money in that pays for no supply), and so on. A stated reason no document
exists, not an excuse for a missing one.
_Deutsch_: Kategorie ohne Beleg
_Avoid_: no-receipt category, exception, uncategorised, missing-receipt flag.
(Stored as `noReceiptCategoryId` / collection `noReceiptCategories`; the rename is
deferred — see [ADR-0001](docs/adr/0001-receipt-means-section-11-only.md).)
_Avoid (de)_: Eigenbeleg (the document FiBuKI generates for one of these, Receipt Lost,
not the category), Ausnahme

**Eigenbeleg**:
The document FiBuKI generates when the User marks a Transaction "receipt lost": a PDF
stating the date and amount (from the bank line), the payee, what was bought and why no
receipt exists, stored as a generated File connected to the Transaction and, like an
Invoice's PDF, never deleted (ADR-0006). It makes the expense credible (§ 138 BAO); it
never creates an input VAT deduction, because § 12 UStG needs another business's
§ 11 invoice. The alternative for a line with no receipt is the No-document Category
"private", which is not a business expense at all.
_English_: none, cite verbatim
_Avoid_: self-receipt, substitute receipt, own receipt, replacement document
_Avoid (de)_: Ersatzbeleg, Quittung

**VAT Treatment**:
What a No-document Category means for the UVA: `exempt-class` (zero input VAT by law),
`documented-elsewhere` (outside the report's scope), or `needs-document` (still on the
chase list — an Eigenbeleg never creates an input VAT deduction). Stored today as
`needs-receipt`.
_Deutsch_: UVA-Wirkung — kein Vorsteuerabzug, nicht UVA-relevant, Beleg ausständig
_Avoid_: tax code, VAT status
_Avoid (de)_: USt-Behandlung, Steuercode, Steuerschlüssel (the Tax Advisor's BMD codes,
downstream of us)

**Documentation State**:
How well a Transaction is evidenced — its Nachweis, not the noun "document": `invoice`,
`receipt-only`, `unknown` (holds Files whose type could not be established),
`no-document-category` (stored `no-receipt-category`), `undocumented`. Derived, never
set. Files outrank a No-document Category, and an invoice outranks a receipt, so extra
Files never downgrade a line. Not the same as `isComplete`, which means only "has some
documentation" and can be set by hand — see
[ADR-0004](docs/adr/0004-is-complete-is-not-documentation-state.md).
_Deutsch_: Nachweis — Rechnung, nur Zahlungsbeleg, unbestimmt, Kategorie ohne Beleg,
kein Nachweis
_Avoid_: complete, documented flag, status
_Avoid (de)_: Status, Vollständigkeit, Belegstatus

**Accepted Receipt**:
A recorded ruling that a `receipt-only` Transaction's evidence is as good as it will
ever get - who ruled, when, why, over which Files. It closes the chase-queue entry
without touching the Documentation State, `isComplete`, the UVA or the BMD Export:
the line stays receipt-only and still carries no input VAT. The ruling goes stale on
its own (derived on read, never deleted) when the connected Files or the
Documentation State change, and it is explicitly revocable. A ruling, never a hide.
_Deutsch_: Akzeptierter Zahlungsbeleg
_Avoid_: dismissed, hidden, resolved, snoozed, whitelisted
_Avoid (de)_: Ausgeblendet, Erledigt, Ausnahme

**Accepted Partial Payment**:
A recorded ruling that a tipped Transaction's bank line really is short of its
documents' total plus tip: a split bill where only a share was paid, or an
instalment, and not a mistyped tip. Who ruled, when, why, over which figures (the
bank amount, each connected File's total and tip). Without it such a line claims
nothing and sits on the UVA review list as `tip-partial-payment`, and the BMD Export
refuses it; with a live ruling both take the paid fraction. Goes stale on its own
(derived on read, never deleted) when the connected Files, their totals or tips, or
the bank amount change, and it is explicitly revocable. A ruling, never a hide.
_Deutsch_: Akzeptierte Teilzahlung
_Avoid_: partial match, underpayment override, accepted shortfall
_Avoid (de)_: Teilabgleich, Fehlbetrag akzeptiert

**UVA**:
The Umsatzsteuervoranmeldung — the periodic VAT return the user's figures feed. FiBuKI
derives and reconciles it; it does not file it.
_English_: none, cite verbatim
_Avoid_: VAT report, tax return, advance VAT return
_Avoid (de)_: USt-Meldung, Steuererklärung (the annual one)

**Supply Kind**:
What a 0% sale is: a Service Abroad (EU or non-EU), an export of goods, or undetermined. A
0% rate alone does not say where the net belongs, so the UVA reads the kind: an export of
goods is KZ 011, a Service Abroad is on no Kennzahl. It comes from the User's override on
the Transaction, then the Invoice's setting, then detection on an uploaded invoice (no VAT
printed, a customer outside Austria); a detected or undetermined kind is flagged (#565).
_Deutsch_: Art der Leistung
_Avoid_: sale type, export flag, zero-rate reason
_Avoid (de)_: Umsatzart

**Service Abroad**:
A B2B service whose place of supply is where the customer is established, outside Austria
(§ 3a Abs 6 UStG). Not taxable in Austria, so it leaves the U30 entirely and shows on the
UVA report's "Not taxable in Austria" line instead. An EU one also belongs on the ZM.
GB and XI customers are non-EU.
_Deutsch_: Leistung mit Leistungsort im Ausland
_Avoid_: export, foreign sale, reverse-charge sale
_Avoid (de)_: Ausfuhr, Exportumsatz

**ZM**:
The Zusammenfassende Meldung: the quarterly or monthly list of EU Services Abroad, due at
the end of the month after the period and dated by when the service was performed, not
when it was paid. FiBuKI warns that one is due; it does not produce or file it.
_English_: none, cite verbatim
_Avoid_: EC Sales List, recapitulative statement

**Filed Record**:
What the User actually filed for one UVA period: every Kennzahl as submitted, recorded by
Mark as filed (editable, for a filing corrected by hand) or by a FinanzOnline submission.
Append-only; a corrected UVA adds a new one. FiBuKI compares it with a fresh calculation
and shows the difference, and never changes it (#564).
_Deutsch_: Eingereichte Werte
_Avoid_: snapshot, submission (that is the FinanzOnline call), filed UVA
_Avoid (de)_: Abgabe, Meldung

**BMD Export**:
The handover file the Tax Advisor imports. The one artefact an advisor judges us on,
and therefore the most strictly tested thing in the codebase.
_English_: none, cite verbatim
_Avoid_: export, dump, CSV
_Avoid (de)_: Export bare, Übergabe

## Getting Files in

**Mail Integration**:
A mailbox the user connected so invoices arrive on their own — one per mailbox, holding
its credentials and search status (when the receipt search last searched it, the Files it
created there, its last error).
_Deutsch_: Postfach
_Avoid_: email account, inbox, connection
_Avoid (de)_: E-Mail-Konto, Posteingang

**Mail Provider**:
The implementation behind a Mail Integration — Gmail via OAuth, or generic IMAP. The
abstraction that keeps self-host on equal footing with cloud.
_Deutsch_: Mailanbieter
_Avoid_: mail service, backend
_Avoid (de)_: Anbieter bare, Dienst

**Sync**:
One run that pulls new messages from a Mail Integration and turns qualifying attachments
into Files. FiBuKI does not sync mailboxes (#103): the receipt search reads every Mail
Integration per open Transaction instead, whatever its Mail Provider (#746). The word
survives for Folder Integrations.
_Deutsch_: Synchronisierung (the act: synchronisieren — Gmail's own word)
_Avoid_: fetch, poll, import (an **Import** is the bank side)
_Avoid (de)_: Abruf, Import, Laden

**Folder Integration**:
A folder in a cloud store (Dropbox, Google Drive) the user connected so Files arrive on their
own: one per folder, holding its credentials, the chosen folder and sync state. Read-only
toward the store (ADR-0009).
_Deutsch_: Ordner-Anbindung
_Avoid_: cloud sync, storage connector, drive integration

**Gone at Source**:
A File whose original was deleted from, or moved out of, its Folder Integration's folder.
Unconnected Files follow into the deleted state; connected ones stay unless the integration
says otherwise (ADR-0009).
_Deutsch_: Im Ordner nicht mehr vorhanden
_Avoid_: orphaned, removed upstream, desynced

## Where it runs

**Cloud**:
The hosted FiBuKI at fibuki.com. Same features as self-host; what differs is verified
OAuth, bank contracts, models and compliance we have already paid for.
_Deutsch_: Cloud
_Avoid_: SaaS edition, hosted version
_Avoid (de)_: gehostete Version

**Self-host**:
The user's own `docker compose up` instance. Multi-tenant code with exactly one tenant —
never a reduced build, never a separate feature set.
_Deutsch_: Self-host
_Avoid_: on-prem, community edition, OSS version
_Avoid (de)_: On-Premise, Eigenbetrieb, Community-Version
