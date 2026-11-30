# Callables

Moved out of `CLAUDE.md` so it loads only when a callable is being added or changed. The pattern itself (all mutations go through a `createCallable()` callable) stays in `CLAUDE.md`.

## Example: Adding a new callable

```typescript
// /functions/src/categories/createCategory.ts
import { createCallable, HttpsError } from "../utils/createCallable";

interface CreateCategoryRequest {
  name: string;
  color: string;
}

interface CreateCategoryResponse {
  success: boolean;
  categoryId: string;
}

export const createCategoryCallable = createCallable<
  CreateCategoryRequest,
  CreateCategoryResponse
>(
  { name: "createCategory" },
  async (ctx, request) => {
    const { name, color } = request;

    if (!name) {
      throw new HttpsError("invalid-argument", "name is required");
    }

    const docRef = ctx.db.collection("categories").doc();
    await docRef.set({
      userId: ctx.userId,
      name,
      color,
      createdAt: FieldValue.serverTimestamp(),
    });

    return { success: true, categoryId: docRef.id };
  }
);
```

```typescript
// /hooks/use-categories.ts
import { callFunction } from "@/lib/firebase/callable";

export function useCategories() {
  // Realtime listener stays in hook
  useEffect(() => { onSnapshot(...) }, [userId]);

  // Mutations call Cloud Function
  const addCategory = useCallback(async (data) => {
    return callFunction("createCategory", data);
  }, []);
}
```

## Available Callables

**Transactions:**

A Transaction dated in the Closed stretch (#794, ADR-0018) is refused by every edit and delete a User or a client can start, naming Closed Through: both update callables (the bulk one per row), `rollbackTransactionCallable` through `update_transaction`, the Partner, No-document Category, Accepted Receipt and Partial Payment callables and tools, `set_booking_accounts`, a suggestion's rejection and its undo, deleting or remapping its Import, `deleteTransactionsBySourceCallable` and `deleteSourceCallable` (whole, before anything is taken apart), a bank disconnect, a sync that replaces a Bank Account's rows, and a Cash Payment's correction and delete. The orphan cleanups keep a closed orphan. The browser cannot write Transactions at all. Inserts are never refused; a Cash Payment and a remap may not land before Tracked From. Automation leaves records outside the open stretch alone (#803).

- `updateTransactionCallable` - Write what a foreign or 0% line is for the UVA (`foreignSupplyKind`, `saleSupplyKind`); refuses any other field (#621)
- `bulkUpdateTransactionsCallable` - Write description, completion or Partner onto many transactions; refuses any other field, and a Partner the caller may not use (#621). A No-document Category is not one of its fields (#630): see the No-document Categories module below
- `deleteTransactionsBySourceCallable` - Delete all transactions for a source, through `deleteSourceTransactions`, which a bank sync whose start year changed also runs (#810): Files detached through the File Connection writer, each No-document Category's count lowered by the deleted Transactions that held it, the quota count lowered only by those it counted (not a finAPI sync's rows, which no writer counts) in the month it tracks (#799). `deleteSourceCallable` (the Bank Account itself) runs the same delete, and `deleteImportRecordCallable` runs it over that Import's Transactions only (`deleteTransactionDocs`, #825), so these four leave the same state behind: `deleteTransactionsBySourceCallable`, a bank sync's start year change, `deleteSourceCallable` and `deleteImportRecordCallable`. The last two check the Closed stretch first, before the Bank Account's Imports or the Import's CSV file go; `deleteSourceCallable` removes the Transactions' edit history and receipt searches last, after the Bank Account, best effort. The orphan cleanup (`deleteOrphanRows`, `functions/src/banking/orphanTransactions.ts`) and a Cash Payment's delete (`deleteCashPayment`, `functions/src/transactions/cashPayment.ts`) run `deleteTransactionDocs` too (#839), so both counts go down there as well: the orphan cleanup over the orphans outside the Closed stretch (a closed orphan stays, and stays counted), a Cash Payment's delete over the one row (adding it counted it toward the quota, unless over the limit)
- `acceptReceiptOnlyCallable` - Record or revoke an Accepted Receipt ruling on a receipt-only transaction (#165)
- `acceptPartialPaymentCallable` - Record or revoke an Accepted Partial Payment ruling on a tipped transaction the bank line does not cover (#554)
- `rollbackTransactionCallable` - Restore the values one history entry says an edit replaced, through `update_transaction`'s rules (only the fields an edit writes; #616)
- `addCashPaymentCallable` (`addCashPayment`) - Add one Cash Payment to a Cash Box by hand (#788). The Cash Payment writer (`functions/src/transactions/cashPayment.ts`) is the only code that creates one, MCP's `add_cash_payment` included: it refuses a Bank Account that is not a Cash Box and a Partner that is not the User's, takes a `YYYY-MM-DD` day and signed integer cents, stores no import job, CSV row, original row or dedupe hash (`addedByHand: true`), counts the row against the transaction quota, logs who added it from the caller (the UI `manual`, MCP and the chat `ai`), then runs Partner matching and the matcher's File suggestions on it
- `addCashPaymentFromFileCallable` (`addCashPaymentFromFile`) - Add a Cash Payment from a File (#789), in the same writer, MCP's `add_cash_payment_from_file` included. The File's day, gross amount (plus a printed tip; money in for an outgoing invoice), name and own Partner are defaults (`cashPaymentDefaults.ts`, which the File detail panel's dialog reads too); values sent win. Without a Cash Box id it takes the User's only one and refuses none or several, naming them. It refuses another User's File or Cash Box (not found) and a File already connected. The row is created by the File Connection writer's `connectFileToNewTransaction`, in one Firestore transaction with its connection (origin `manual`, `mcp` or `agent` from the caller), so a refused connect leaves no row and both activity logs record it
- `correctCashPaymentCallable` (`correctCashPayment`) / `deleteCashPaymentCallable` (`deleteCashPayment`) - Correct (day, signed amount, name, description) or delete one Cash Payment, in the same writer (#790, ADR-0017). Both refuse a Transaction without `addedByHand` (a CSV row on a Cash Box included) and a row whose day, or for a move the new day, falls in a month or quarter with a filed UVA record, naming the period. A correction to money out is refused while the row has a money-in-only category (#883); the User removes the category first. A correction logs one activity entry, before and after; one that changes nothing writes nothing. A delete runs the shared `deleteTransactionDocs` (#839): it takes the File Connections apart through the File Connection writer's `detachTransactions` (logged on each File, suggestions of it dropped), leaves the Files, deletes the row, lowers its No-document Category's count and gives back the quota slot adding it took (in the month the quota tracks), then removes its edit history and receipt searches. The general Transaction update callables keep refusing date, amount and name (#621). No MCP tool deletes

**AI tools:**
- `runToolCallable` (`runTool`) - Run one tool from `functions/src/tools/definitions.ts` as the session's User, through the handler MCP uses (#616)
- `submitChatFeedbackCallable` (`submitChatFeedback`) - Thumbs up or down (and a comment) on one chat turn, stored on its trace `chatTraces/{uid}_{turnId}`; the id is built from the caller's uid, so only a turn of their own (docs/buki-rubric.md)
- `listChatTracesCallable` (`listChatTraces`) - The newest chat traces with their rubric verdicts, for the admin trace page; admins only, decided from the verified token

**Files:**
- `connectFileToTransactionCallable` - Connect file to transaction. Takes the Connection Origin (`manual`, `suggestion`, `agent`, `auto`); an accepted suggestion sends no score, the server reads the stored one
- `disconnectFileFromTransactionCallable` - Disconnect file from transaction
- `refreshTransactionMatchesCallable` - Run the matcher on one File ("refresh matches"); it auto-connects under the upload trigger's rules
- `getCombinedMatchesCallable` / `acceptCombinedMatchCallable` / `rejectCombinedMatchCallable` (`getCombinedMatches`, `acceptCombinedMatch`, `rejectCombinedMatch`) - A Transaction's Combined Matches (#875, #879), asked of the matcher on every read and never stored. Accept re-runs the matcher and connects only a set it proposes now, at its score, one File Connection per File (origin `suggestion`, MCP's `accept_combined_match` `mcp` or `agent`) sharing a `combinedMatchId`. Reject stores the set on the Transaction (`rejectedCombinedMatches`, built in `files/dismissSuggestionOps.ts` beside the pair Rejection), refused in the Closed stretch; nothing is written on the Files. MCP's `list_combined_matches` and `reject_combined_match` go through the same operations (`matching/combinedMatchOps.ts`)

**File Connections have one writer** (`functions/src/fileConnections/`, #612): connect,
Unlink and the bulk removals (deleting a File, deleting Transactions with their bank
account or import, the Copy swap) all go through it, and no other code writes a
`fileConnections` record, a File's `transactionIds` or a Transaction's `fileIds`. Its
rules key on the Connection Origin (`rules.ts`). A guard test fails on a new writer; a
Next API route connects through the callable as the user (`lib/api/connect-file.ts`).
It refuses a connect (reason `closed`), an Unlink, a Rejection with it and the Copy swap
when the Transaction is in the Closed stretch (#801, ADR-0018), reading the settings inside
its Firestore transaction; a row the same plan creates is an insert and passes.
The automatic connects (the upload trigger and refresh matches, find-receipt, Partner
matching) pass `onlyUnconnectedFile`: a File the writer reads, inside its transaction,
as already on another Transaction is refused, so two runs that both judged it
unconnected leave it on one (#841). A further instalment (#615) and a paired connect
(#571) are exempt, as the matcher's own selection exempts them.

**A File Connection records what it taught its Partner** (`taught` on the record, #606):
the Partner, the email domain only if this connect added it, and the file source
patterns it created or counted (an automated connect has none). A plain Unlink keeps
the domain and lowers the record's search pattern as before. An Unlink with a Rejection
takes back exactly what was taught: the domain goes unless another File Connection of
that Partner has a File from the same sender, and the other taught patterns lose one
use. Only what the connect itself added is taken back: a domain File Partner matching
learned from the File before the connect stays, and so does a pattern another File
Connection on the same Transaction counted. The record is written with `taught` pending,
so it is never read as one from before #606, and a Rejection that lands before the
lesson is honoured once the lesson has. After a Partner merge the lesson is taken back on
the Partner that stays. A record from before #606 falls back to the File's sender domain
and the Transaction's Partner. `listEmailDomainSuspectsCallable` (`listEmailDomainSuspects`,
admins only) lists one domain on several Partners and a domain on a Partner with no
File from that sender; it writes nothing.

A File dated in the Closed stretch (#801) keeps its facts: the one File-facts applier
refuses the panel's and MCP's corrections and the not-invoice ruling, and a correction that
would date a File there. The recipient ruling and marking the File as a Copy are refused too:
both decide whether its VAT is in the UVA. Automation does not go through that refusal: the
Extraction, matching and the re-scores skip a File or a Transaction outside the open stretch
before they write (#803). The one-time backfills (decoded entity names, derived Due and Debit
Dates) neither ask nor skip; they store only what the record already derives. A metadata
update refuses everything but a rename or thumbnail, which covers both File Partner callables
and tools. Deleting or splitting a Closed File, or a File on a Closed Transaction, is refused;
the folder sync leaves such a File. Lifting a Rejection refuses a Closed Transaction.
- `updateFileCallable` - Update file metadata
- `assignPartnerToFileCallable` / `removePartnerFromFileCallable` - A File's Partner, through `functions/src/files/filePartner.ts`, the path MCP's `assign_partner_to_file` / `remove_partner_from_file` use too: the User's own or a Global Partner, the Partner worker cancelled on a manual assign, a removed automatic assignment recorded on the Partner (#627)
- **Partner email learning** (`functions/src/partners/emailLearning.ts`, #631) is the only writer of a Partner's `emailDomains` and `emailSearchPatterns`. Each change is one transaction on the Partner, a pattern is found by its text (never its position), and a domain change stamps `emailDomainsUpdatedAt`; the changed list re-runs File matching for the Partner. Only the User's own Partner learns. What a File Connection teaches, File Partner matching and the Gmail learn-pattern and disconnect routes all go through it; `partners/__tests__/emailLearning-one-writer.test.ts` fails on a writer outside it. The Partners table is read-only for the browser. Its two callables:
  - `addEmailDomainToPartnerCallable` (`addEmailDomainToPartner`) - The connect overlay's "add this domain": `{ partnerId, domain }`; refuses anything that is not a host name
  - `removeEmailPatternFromPartnerCallable` (`removeEmailPatternFromPartner`) - The Partner panel's "remove this pattern": `{ partnerId, pattern }`, by the pattern's text
- `deleteFileCallable` - Delete a file: hides it, undone by `restoreFile`, never touches the stored bytes. Refuses a FiBuKI-generated invoice document (ADR-0006)
- `purgeFilesCallable` - Purge deleted files: destroys the stored bytes (verified) and reduces the record to dedup keys. Deleted-files view only; never on the MCP/tool surface
- `splitFileCallable` / `dismissSplitSuggestionCallable` - Split a PDF holding several invoices or Receipts into one File per range (parts take over the File Connections, the original is deleted and cannot be restored while a part lives), and "not a bundle" for the Extraction's split suggestion (#550)
- `markFileAsCopyCallable` / `unmarkFileAsCopyCallable` / `makeFileTheOriginalCallable` - Mark a File as a Copy of another, "Not a Copy" (undo or decline, stores a standing ruling), and swap a Copy with its original (#162, ADR-0010). A Copy holds no File Connection

**Invoice Corrections (#564, ADR-0010):**
- `linkCorrectionCallable` / `unlinkCorrectionCallable` - Link a correction File to the File it corrects (also accepts a suggestion), or unlink / decline one; a declined pair is never linked automatically again
- `getCorrectionCallable` - What a File corrects and who paid the original, or a Transaction's related refund or purchase
- `backfillCorrectionLinksCallable` - Run the correction check over the user's existing Files once

**Receipt Links (#571, ADR-0012):**
- `linkReceiptCallable` / `unlinkReceiptCallable` - Link a Receipt to the invoice it pays (also accepts a suggestion), or unlink / decline a pair; a declined pair is never linked or suggested automatically again. Connecting either File of a linked pair connects the other (`auto`, reason `paired`)
- `getReceiptLinkCallable` - A File's invoice or Receipts, and its pairing suggestions
- `backfillReceiptPairsCallable` - Run the suggestion side of the pair check over the user's stored Files once; records no link

**Business identity (#632):**
- `saveIdentityCallable` (`saveIdentity`) - The settings screen's and the Partner panel's "this is me" save. The identity module (`functions/src/identity/identity.ts`) is the one writer of the identity in `users/{uid}/settings/userData`, MCP's `create_identity_entity` / `update_identity_entity` included: it normalises as the browser did, merges (the FinanzOnline status survives), refuses fields the identity does not hold and a Partner id that is not the User's own. The browser only reads the document. The server's own writers go through it too (#734), each in a transaction that reads first: the identity Partner sync links its Partners with `linkIdentityPartners`, a Partner merge repoints with `repointIdentityPartners`, and the account import wipes and restores with `deleteIdentity` / `restoreIdentity`: the wipe takes out only the identity and leaves the FinanzOnline status in place, and the restore writes the export's identity like a save (normalised, merged, without a Partner that is not the User's own), never the export's FinanzOnline status (#840). `functions/src/identity/__tests__/one-writer.test.ts` fails on a writer outside the module, by field name or by a write on the document's ref. Its allowances are single writes, each with its reason: the FinanzOnline callables' merge of their own `finanzonline` field, account deletion's delete, and the legacy account migration's whole-document copy

**Fiscal Years (#794, ADR-0018):**
- `getFiscalYearsCallable` (`getFiscalYears`) - The User's fiscal year start month, Tracked From and Closed Through, with the latest change records. The first read stores the default with an `initial` record
- `updateFiscalYearsCallable` (`updateFiscalYears`) - Change any of the three; the only writer of `users/{uid}/settings/fiscalYears` beside MCP's `set_fiscal_years`, both through `fiscalYears/fiscalYears.ts`. Refuses a gap or a closed stretch inside untracked time, and Tracked From moved later over months holding Transactions or Files. Refuses a month after the current one. Reads, checks and writes in one transaction. Every change appends one record to `users/{uid}/fiscalYearChanges` (who, when, via, previous, next) and returns it; a refusal carries `details.reason`
- `previewUntrackedImportCallable` (`previewUntrackedImport`) - Read-only (#805). Takes an Import's rows counted per month and answers how many lie before Tracked From, per fiscal year, with the settings change for "track as closed" (Tracked From back to the earliest such fiscal year; while nothing is closed, Closed Through to the month before the old Tracked From) and "track as open" (only while nothing is closed). The Import page sends the chosen change to `updateFiscalYears`; first setup sends its picks there too, so neither is a second settings writer
- `getBankAccountsNoLongerInUseCallable` (`getBankAccountsNoLongerInUse`) - Read-only (#817). The ids of the User's Bank Accounts that are no longer in use: at least one Transaction, the latest dated on or before Closed Through, no finAPI or TrueLayer connection. Derived on every call through the one rule (`sources/bankAccountUse.ts`), never stored: it reads the stored Closed Through (and stores no default), and one Transaction per unconnected Bank Account. The Bank Account list groups by it, and the pickers (Cash Box, linked account, link to existing) order by it
- `getUntrackedFilesHintCallable` / `dismissUntrackedFilesHintCallable` (`getUntrackedFilesHint`, `dismissUntrackedFilesHint`) - Files dated before Tracked From are kept, never skipped; the hint counts the ones not yet seen per fiscal year, and dismissing stores the counts shown in `users/{uid}/settings/untrackedFilesHint` (server-only), so the hint comes back only for later documents
- **The No-document Categories module** (`functions/src/noReceiptCategories/`, #629, #630) is the only writer of a No-document Category and of a Transaction's category fields (`noReceiptCategoryId`, `noReceiptCategoryTemplateId`, `noReceiptCategoryMatchedBy`, `noReceiptCategoryConfidence`, `receiptLostEntry`, `categorySuggestions`); the browser reads the table and writes nothing. Every assign and remove moves the category's `transactionCount` in the transaction that changes the row, and only when the row's category actually changes, so repeating one counts once. What a write teaches is a stored lesson (`users/{uid}/categoryLessons`, server-only), written in the row's transaction and run after it, one teaching run at a time per User (#848); a lesson that fails or does not finish within `CATEGORY_LESSON_TIMEOUT_MS` is retried after `CATEGORY_LESSON_RETRY_DELAY_MS`, at most `CATEGORY_LESSON_MAX_ATTEMPTS` times, then kept as `failed` for 30 days; the `processCategoryLessons` schedule resumes what a restart left and drops expired failures. One lesson per Transaction and category (a newer write replaces it), each step checked against the row when it runs, so an older retry cannot undo a newer choice; a Partner, category or Transaction that is gone makes its step done. The account deletion deletes the table. Automatic matching's assign reads the row in its transaction and only writes the category (an atomic count increment), so many rows matched to one category at once all land (#848). Who made a write is the surface's, never the request's (#838): a callable is the User's (`manual`, `suggestion` for an accepted one), MCP and runTool are `ai`, automatic matching `auto`. Its `__tests__/one-writer.test.ts` fails on a writer outside the folder. Each callable refuses a closed Transaction and another User's ids:
  - `assignNoReceiptCategoryCallable` (`assignNoReceiptCategory`) - Assign a category (the User, or an accepted suggestion): `matchedBy` is `manual` or `suggestion`, anything else is refused; a `confidence` in the request is ignored, the row's is kept. Takes back a recorded removal of the Transaction and re-runs the Partner's category learning. A money-in-only category (a template with `direction: "in"`, Compensation & Grants, #883) is refused for a Transaction that is not money in, here and in every surface that assigns through it. A category whose template requires confirmation (Compensation & Grants) is only ever suggested, never applied by matching, and assigning it teaches no Partner or pattern. One writer with MCP's `assign_no_receipt_category`
  - `assignReceiptLostCategoryCallable` (`assignReceiptLostCategory`) - Mark a Transaction "receipt lost": `{ transactionId, reason, description? }`. The reason is required; the User's Receipt Lost category is found on the server (seeded if missing). The only writer of `receiptLostEntry`
  - `removeNoReceiptCategoryCallable` (`removeNoReceiptCategory`) - Remove a Transaction's category, with what it teaches: an automatic or suggested one is recorded on the category as a manual removal, the Partner stores the removal and re-learns, and category matching runs again for the Transaction. One writer with MCP's `remove_no_receipt_category`
  - `setNoReceiptCategoryForTransactionsCallable` (`setNoReceiptCategoryForTransactions`) - The User's bulk category edit: `{ ids, categoryId | null }`, each row once through the assign and remove above and logged as the User's. The chat agent's bulk edit is MCP's `set_no_receipt_category_for_transactions` through runTool, the same loop logged as the assistant's (#838). What the rows teach is taught once after all are written: one learning run per Partner and category
  - `seedNoReceiptCategoriesCallable` (`seedNoReceiptCategories`) - Give the caller a category for every template they have none for. Idempotent; seeds nothing while a data import runs
  - `retriggerNoReceiptCategoriesCallable` (`retriggerNoReceiptCategories`) - The admin categories page's repair of the caller's own categories: seed, re-point orphaned references, recount
  - `removePartnerFromNoReceiptCategoryCallable` (`removePartnerFromNoReceiptCategory`) - Take one Partner off a category's `matchedPartnerIds`
  - `migrateNoReceiptCategoryRefsCallable` (`migrateNoReceiptCategoryRefs`) - Re-point Transactions whose category no longer exists; keeps a closed Transaction's reference and counts it in `keptClosed`
  - Automatic matching (`matchCategories` and the Transaction and category triggers) stores its result through the module's `categoryMatchWriter`, so an automatic assignment counts too. It never suggests a money-in-only category for money out, and `matchCategories` seeds first when the User lacks a category for any template, so a template added later reaches existing Users (#883)

**UVA filing:**
- `markUvaPeriodFiledCallable` - Record what was filed for a period (append-only, editable figures); refused while the period has blockers
- `getUvaFiledStatusCallable` - Blockers, filed vs now per Kennzahl, and earlier filed periods whose figures moved

**Inbound email addresses (#626):**
- `createInboundEmailAddressCallable` / `updateInboundEmailAddressCallable` / `regenerateInboundEmailAddressCallable` / `deleteInboundEmailAddressCallable` - The table's only writers. The User sets the display name, allowed domains and active/paused; the daily limit and the counters are the server's, and a request naming them is refused. One active address per User: create returns the active one if there is one, and resuming or regenerating while another is active is refused (decided in a transaction on `users/{uid}/settings/inboundEmail`)

**Preset Partners (#836):**
- `syncPresetPartnersCallable` (`syncPresetPartners`) - Admins only, decided from the verified token. Applies the preset list (`functions/src/partners/presetPartners.ts`, which the browser imports through `lib/data/preset-partners.ts`) to a deployment whose presets are enabled. Each stored preset keeps the list values the sync last wrote (`presetList`); what differs from them was added since (an admin, or a promotion's aliases) and stays. Aliases and patterns become the list's plus those additions, minus an alias that is now another preset's name or alias and a pattern that matches one. A pattern on the names guard's allow-list (`ALLOWED_PATTERN_MATCHES`) may match the preset it names. VAT id, website and country take the list's value when the stored one is empty or the one last written, so a value the list dropped is cleared; any other stored value stays and is reported as a conflict (a website or country the list has none for stays unreported). On the first run (no `presetList` yet) every stored extra stays except those that are now another preset's, and the entries the list dropped from every preset (`RETIRED_PRESET_ALIASES`, `RETIRED_PRESET_PATTERNS`); a stored VAT id that is exactly the one #361 removed or corrected for that preset (`RETIRED_PRESET_VAT_IDS`) takes the list's value, any other differing VAT id, website or country is a conflict. Creates a preset the deployment lacks; leaves and reports a stored preset the list no longer has. A stored document matches at most one list entry. Writes no User Partner and no Transaction: the catalog version it raises re-matches unassigned Transactions on each User's next catch-up, and an assigned Transaction keeps its Partner. A second run writes nothing. Refuses a deployment with no preset (`failed-precondition`)

**Imports:**
- `bulkCreateTransactionsCallable` - Bulk create transactions from CSV. Skips rows before Tracked From and returns `untrackedCount` and `untrackedByFiscalYear`, as `import_transactions` and the bank syncs do (#794)
- `createImportRecordCallable` - Create import record
