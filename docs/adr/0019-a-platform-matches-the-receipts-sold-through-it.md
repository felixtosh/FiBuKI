# A Platform matches the receipts sold through it

_Status: accepted (2026-11-30), from the #873 spec, approved by the author of
[ADR-0003](0003-partner-is-the-supplier.md), the account owner. Supersedes ADR-0003's
clause that the Invoicing Agent is never used to match a Transaction. Builds on
[ADR-0011](0011-a-transactions-partner-is-the-payee.md)._

Many receipts are issued by one business and paid to another. An Amazon marketplace
receipt names the seller, while the bank line says `AMZN Mktp DE*...`. An Uber or Bolt
receipt names the driver's company, while the bank line says `UBR* PENDING.UBER.COM` or
`BOLT.EU`. An eDreams booking is charged as Opodo. A File's Partner is the business that
did the work (ADR-0003), a Transaction's Partner is the payee (ADR-0011), and the matcher
never connected the two names. A receipt with the exact amount, dated the day before the
charge, scored 77 and stayed a suggestion. On one real self-host account, about 60 of the
83 correct suggestions FiBuKI did not connect were such receipts.

## The rule

A **Platform** is a business that collects a payment on behalf of the Partner that did the
work: a marketplace, a ride-hailing service, a travel agency. FiBuKI knows a built-in list
of them, each with the bank-line patterns that make it a Transaction's payee, the words
that name it as a business, and the phrases a document prints when the sale went through
it.

A File has a Platform when:

- its Invoicing Agent is one (Amazon, Uber, Bolt write the seller's or driver company's
  receipt in its name);
- its issuer or its sender is one (Amazon selling its own stock, an order mail from
  `amazon.de`);
- its text prints one of the Platform's sold-through phrases: for Amazon, the footer it
  puts on a marketplace seller's invoice ("Um unseren Kundenservice zu kontaktieren,
  besuche www.amazon.de/contact-us", on any Amazon country domain), "Bestellt über
  Amazon", "Verkauft von … über Amazon", "sold by … via Amazon" or "Amazon Marketplace";
  for AliExpress, the notice on a store's receipt ("Items are sold by a third-party
  seller, not AliExpress"); or
- its Partner learned one from the User's own connections: at least two of the Partner's
  Files connected to that Platform's charges by a User's pick, an accepted suggestion, MCP
  or the agent. Automation's own connections never teach it.

A Platform the document's text merely mentions does not count. A seller's invoice that
names Amazon in a delivery note or a product name ("Hülle für Amazon Echo", "Amazon
Basics") was not sold through Amazon, and with a cent-exact amount it would connect by
itself to an unrelated Amazon charge. A sold-through phrase is different: it says the sale
went through the Platform, and a third-party seller's marketplace invoice often carries
nothing else that names Amazon. The phrases are data in the built-in list; a Platform with
no obvious one has none, and its receipts get it only from their writer, issuer or sender
or by the Learned Pattern. The replay keeps a File's matched phrases when it drops the
text, so its copy has the File's Platform.

When the File's Platform is the Transaction's payee, the Match Source "Platform" adds a
Partner-level Score of 15. It counts only where no Partner Score applies, so it never
stacks with one.

The Invoicing Agent and the File's Platform **may** be matched against the Transaction's
payee. They still never replace the File's Partner, and the File's Partner never replaces
the Transaction's.

## Why eager

No gate beyond the existing ones. The amount and date Scores carry the weight; the Platform
Score only takes away the penalty for a payee name that can never match the seller. The
tie rule and Rejections apply unchanged, so two equal Amazon charges stay suggestions.

The Score does not raise the date Score, as a Partner Score does. A Partner Score boosts
the date to tell one month's invoice from the next of the same Partner; a Platform is paid
by many sellers, so that reasoning does not carry over. It also keeps a Platform hit from
connecting a different amount: a 1 % difference on the same day scores 38 + 25 + 15 = 78.
Only a cent-exact amount within three days reaches the auto threshold.

## Consequences

- The learned Platform is read from the File Connections each time a Partner is scored, not
  stored on the Partner: an Unlink removes a File Connection, so it takes the lesson back
  with nothing to undo.
- A Platform's noise in a bank line (`MKTP`, `PENDING`) is a generic banking term and no
  longer reaches a Partner name comparison.
- A Platform's charge is never filled from its Files by the payee rule (ADR-0011), even
  when every File names the same seller. The seller is not the payee, and a seller on the
  line would match the next charge of that Platform against one seller. The line keeps no
  Partner until Partner matching gives it the Platform. A seller such a line took before
  this rule goes when one of its Files is disconnected.
