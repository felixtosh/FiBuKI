/**
 * IMAP implementation of MailProvider.
 *
 * Talks to any IMAP server (Migadu, Fastmail, dovecot, Gmail-via-app-password)
 * over imapflow. Owns the IMAP search dialect and BODYSTRUCTURE parsing, and
 * returns the same provider-neutral MailMessage shape the queue worker already
 * consumes from GmailProvider.
 *
 * Connection model: one short-lived connection per provider instance (= per
 * queue item). The worker calls search -> getMessage* -> getAttachment* ->
 * close() serially, so we open the mailbox read-only (EXAMINE) once and release
 * it in close(). No IDLE, no pooling.
 */

import { ImapFlow, MessageStructureObject } from "imapflow";
import { Readable } from "stream";
import {
  MailAttachment,
  MailBody,
  MailMessage,
  MailMessageRef,
  MailProvider,
  MailSearchLimitation,
  MailSearchOptions,
  MailSearchPage,
} from "../provider";
import {
  INVOICE_KEYWORDS,
  MAX_EMAILS_PER_BATCH,
  MAX_IMAP_ATTACHMENT_CHECKS,
  MAX_IMAP_SCAN_MESSAGES,
  isInvoiceAttachment,
} from "../constants";

/** Candidates whose BODYSTRUCTURE one fetch reads, for the attachment check. */
const ATTACHMENT_CHECK_BATCH = 50;

/** Everything ImapProvider needs to reach one mailbox. */
export interface ImapConfig {
  host: string;
  port: number;
  /** Implicit TLS (port 993). */
  secure: boolean;
  /** Accept a self-signed server cert (internal hosts only). */
  allowSelfSigned: boolean;
  /** Mailbox to read; defaults to INBOX at the call site. */
  mailbox: string;
  /**
   * Narrow the server-side SEARCH with invoice keywords before the
   * BODYSTRUCTURE mimetype filter. Optimization only; some servers do weak
   * substring matching, so it can be disabled per integration.
   */
  keywordPrefilter: boolean;
  user: string;
  password: string;
}

/**
 * Whole calendar days, in UTC like imapDate below (stored dates are UTC
 * midnight of the Vienna day). setDate() counted in the host's time zone, so
 * on a non-UTC host a DST change moved the result an hour and the window lost
 * its last day.
 */
function addDays(date: Date, days: number): Date {
  return new Date(date.getTime() + days * 24 * 60 * 60 * 1000);
}

/**
 * IMAP date literal (`YYYY-MM-DD`, imapflow formats it to `DD-Mon-YYYY`).
 *
 * Passed as a STRING, not a Date, on purpose: imapflow rewrites a Date `since`/
 * `before` into the WITHIN extension (`OLDER`/`YOUNGER <seconds-from-now>`) when
 * the server advertises WITHIN — which is a rolling window (wrong for a fixed
 * dateFrom/dateTo) and, for `before: ~now`, compiles to `OLDER 0`, which dovecot
 * rejects as "Invalid search interval". A string value keeps it on absolute
 * SINCE/BEFORE against INTERNALDATE.
 */
function imapDate(date: Date): string {
  return date.toISOString().slice(0, 10);
}

/**
 * imapflow hands a date back as the raw header string when it cannot parse it
 * (INTERNALDATE and the envelope's Date alike). Such a value is no date.
 */
function validDate(value: Date | string | undefined): Date | undefined {
  if (value === undefined) return undefined;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? undefined : date;
}

function streamToBuffer(stream: Readable): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    stream.on("data", (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
    stream.on("end", () => resolve(Buffer.concat(chunks)));
    stream.on("error", reject);
  });
}

/** Filename of a body part, from disposition params or content-type name. */
function partFilename(node: MessageStructureObject): string | undefined {
  return (
    node.dispositionParameters?.filename ||
    node.parameters?.name ||
    undefined
  );
}

/**
 * Walk a BODYSTRUCTURE tree, keeping parts that are invoice-type attachments.
 * Mirror of GmailProvider's extractAttachments over Gmail payload parts.
 */
function extractAttachments(root: MessageStructureObject | undefined): MailAttachment[] {
  const out: MailAttachment[] = [];

  function walk(node: MessageStructureObject | undefined): void {
    if (!node) return;

    const type = (node.type || "").toLowerCase();
    const filename = partFilename(node);
    const isAttachment =
      node.disposition?.toLowerCase() === "attachment" || Boolean(filename);

    if (isAttachment && filename && isInvoiceAttachment(type, filename)) {
      out.push({
        // Non-multipart messages carry no part number; the whole body is "1".
        attachmentId: node.part || "1",
        filename,
        mimeType: type,
        size: node.size || 0,
      });
    }

    for (const child of node.childNodes || []) {
      walk(child);
    }
  }

  walk(root);
  return out;
}

/**
 * The first inline text/html and text/plain parts of a BODYSTRUCTURE tree:
 * the message's own body, not a part attached to it (#245).
 */
function findBodyParts(
  root: MessageStructureObject | undefined
): { html?: string; text?: string } {
  const found: { html?: string; text?: string } = {};

  function walk(node: MessageStructureObject | undefined): void {
    if (!node) return;
    const type = (node.type || "").toLowerCase();
    const isAttachment =
      node.disposition?.toLowerCase() === "attachment" || Boolean(partFilename(node));

    if (!isAttachment) {
      // A single-part message carries no part number; its body is "1".
      if (type === "text/html" && !found.html) found.html = node.part || "1";
      if (type === "text/plain" && !found.text) found.text = node.part || "1";
    }

    for (const child of node.childNodes || []) {
      walk(child);
    }
  }

  walk(root);
  return found;
}

/** Render an envelope address list as a raw `Name <addr>` From header. */
function formatFrom(
  from: Array<{ name?: string; address?: string }> | undefined
): string {
  if (!from || from.length === 0) return "";
  const { name, address } = from[0];
  if (name && address) return `${name} <${address}>`;
  return address || name || "";
}

/** One IMAP SEARCH query object, as imapflow's `search()` takes it. */
type ImapSearchQuery = Parameters<ImapFlow["search"]>[0];

/** `kw` in the Subject or the body — one keyword, wherever it shows up. */
function keywordClause(keyword: string): ImapSearchQuery {
  return { or: [{ subject: keyword }, { body: keyword }] };
}

/**
 * The invoice sweep: ANY of the shared keywords hits. One flat OR, the exact
 * shape the Sync worker has sent since before terms existed.
 */
function anyKeyword(keywords: string[]): ImapSearchQuery {
  return { or: keywords.flatMap((k) => [{ subject: k }, { body: k }]) };
}

/**
 * Terms a caller named: ALL of them must hit, because "netflix rechnung"
 * means both words (#240).
 *
 * IMAP ANDs juxtaposed keys, but a query object holds one `or`, so the
 * conjunction of two OR-clauses is spelled by De Morgan — NOT (NOT a OR NOT b).
 * It is core IMAP4rev1, and a server that still will not run it throws, which
 * drops the search to the bounded local scan.
 */
function allClauses(clauses: ImapSearchQuery[]): ImapSearchQuery {
  if (clauses.length === 1) return clauses[0];
  return { not: { or: clauses.map((c) => ({ not: c })) } };
}

/**
 * Every named keyword AND at least one word of every any-of group (#274). A
 * group is the same flat OR the invoice sweep sends, over its own words.
 */
function namedTerms(keywords: string[], anyOf: string[][]): ImapSearchQuery {
  return allClauses([...keywords.map(keywordClause), ...anyOf.map(anyKeyword)]);
}

export class ImapProvider implements MailProvider {
  private config: ImapConfig;
  private client: ImapFlow | null = null;

  constructor(config: ImapConfig) {
    this.config = config;
  }

  /** Lazily connect and select the mailbox read-only. */
  private async connect(): Promise<ImapFlow> {
    if (this.client) return this.client;

    const client = new ImapFlow({
      host: this.config.host,
      port: this.config.port,
      secure: this.config.secure,
      auth: { user: this.config.user, pass: this.config.password },
      logger: false,
      ...(this.config.allowSelfSigned
        ? { tls: { rejectUnauthorized: false } }
        : {}),
    });

    await client.connect();
    // EXAMINE (read-only) — never writes \Seen or touches the maildir.
    await client.mailboxOpen(this.config.mailbox, { readOnly: true });
    this.client = client;
    return client;
  }

  /**
   * Execute one provider-neutral search (#240).
   *
   * Keywords and the sender go to the server as SEARCH keys, which is the whole
   * point of lowering the manual attach path's query to this vocabulary: a
   * mailbox that can answer does the work itself. Two terms it cannot answer
   * are reported rather than dropped — attachment filenames (IMAP SEARCH has no
   * key for them) and the attachment flag (BODYSTRUCTURE is only visible after
   * a fetch, so the provider reads it itself, bounded, before it cuts the page).
   *
   * When the server rejects the keyword search — dovecot and friends do reject
   * BODY searches on some mailboxes — the fall-back is a bounded fetch of the
   * newest MAX_IMAP_SCAN_MESSAGES envelopes in the window, matched locally.
   * Bounded, because an unbounded walk of a large mailbox is a hang, and
   * narrower than the search it replaces: an envelope carries no body, so the
   * scan matches Subject and From where the server matched Subject and body.
   * Both the bound and the lost field are reported in `limitations`.
   */
  async search(opts: MailSearchOptions): Promise<MailSearchPage> {
    const client = await this.connect();
    const limitations: MailSearchLimitation[] = [];

    const window = {
      since: imapDate(opts.dateFrom),
      // IMAP `before` is exclusive on the date; +1 day makes dateTo inclusive.
      before: imapDate(addDays(opts.dateTo, 1)),
    };

    // The caller's keywords, or — when it names none — the invoice list this
    // integration may have opted out of pre-filtering with. An explicitly named
    // keyword is never dropped for `keywordPrefilter`: that flag turns off an
    // optimisation, not the search the caller asked for.
    const anyOf = (opts.anyOf ?? []).filter((g) => g.length > 0);
    const named = opts.keywords !== undefined || opts.anyOf !== undefined;
    const keywords =
      opts.keywords ?? (named ? [] : this.config.keywordPrefilter ? INVOICE_KEYWORDS : []);

    if (opts.filenames?.length) {
      limitations.push({
        constraint: "filenames",
        handling: "unsupported",
        detail:
          "IMAP SEARCH has no attachment-filename key, so the results are not narrowed by filename.",
      });
    }
    const query: ImapSearchQuery = { ...window };
    if (keywords.length > 0 || anyOf.length > 0) {
      Object.assign(query, named ? namedTerms(keywords, anyOf) : anyKeyword(keywords));
    }
    if (opts.from) {
      query.from = opts.from;
    }

    let uids: number[];
    try {
      const found = await client.search(query, { uid: true });
      uids = (found || []).slice().sort((a, b) => b - a); // newest UID first
    } catch (error) {
      uids = await this.scanWindow(client, window, keywords, anyOf, named, opts.from, limitations, error);
    }

    // Cursor = last UID of the previous page; continue strictly below it.
    const cursor = opts.pageToken ? Number(opts.pageToken) : undefined;
    const remaining =
      cursor !== undefined ? uids.filter((u) => u < cursor) : uids;

    const limit = opts.limit ?? MAX_EMAILS_PER_BATCH;

    if (opts.hasAttachment === false) {
      const page = remaining.slice(0, limit);
      const hasMore = remaining.length > page.length;
      return {
        messages: page.map((uid) => ({ id: String(uid) })),
        nextPageToken:
          hasMore && page.length > 0 ? String(page[page.length - 1]) : undefined,
        ...(limitations.length > 0 ? { limitations } : {}),
      };
    }

    const { page, nextPageToken, stopped } = await this.keepWithAttachments(
      client,
      remaining,
      limit
    );
    limitations.push({
      constraint: "hasAttachment",
      handling: "scanned",
      detail:
        "IMAP SEARCH cannot see attachments, so the provider reads each match's " +
        "BODYSTRUCTURE, newest first, and keeps those with an invoice-type " +
        `attachment, reading at most ${MAX_IMAP_ATTACHMENT_CHECKS} per page.` +
        (stopped
          ? ` It stopped at that bound before the page was full; the next page ` +
            `continues below the last message read.`
          : ""),
    });
    return {
      messages: page.map((uid) => ({ id: String(uid) })),
      nextPageToken,
      ...(limitations.length > 0 ? { limitations } : {}),
    };
  }

  /**
   * The attachment flag, honoured before the page is cut (#768): read each
   * candidate's BODYSTRUCTURE, newest first and a batch at a time, and keep
   * those with an invoice-type attachment until the page is full. Cutting the
   * page first let mail without attachments take every slot.
   */
  private async keepWithAttachments(
    client: ImapFlow,
    candidates: number[],
    limit: number
  ): Promise<{ page: number[]; nextPageToken?: string; stopped: boolean }> {
    const page: number[] = [];
    const bound = Math.min(candidates.length, MAX_IMAP_ATTACHMENT_CHECKS);
    let read = 0;

    while (read < bound && page.length < limit) {
      const batch = candidates.slice(read, Math.min(read + ATTACHMENT_CHECK_BATCH, bound));
      const withAttachment = new Set<number>();
      for await (const msg of client.fetch(
        batch,
        { uid: true, bodyStructure: true },
        { uid: true }
      )) {
        if (msg.uid !== undefined && extractAttachments(msg.bodyStructure).length > 0) {
          withAttachment.add(msg.uid);
        }
      }
      // The server answers in its own order; the page keeps ours.
      for (const uid of batch) {
        read++;
        if (withAttachment.has(uid)) page.push(uid);
        if (page.length === limit) break;
      }
    }

    const hasMore = read < candidates.length;
    return {
      page,
      nextPageToken:
        hasMore && read > 0 ? String(candidates[read - 1]) : undefined,
      stopped: hasMore && page.length < limit,
    };
  }

  /**
   * Fall-back for a server that will not run the keyword search: list the
   * window by date alone, keep the newest MAX_IMAP_SCAN_MESSAGES UIDs, and
   * match Subject/From ourselves over their envelopes.
   *
   * Both halves of the bound are reported — the keywords were matched locally
   * rather than by the server, and, if the window held more messages than the
   * scan reached, that the window was not exhausted.
   */
  private async scanWindow(
    client: ImapFlow,
    window: { since: string; before: string },
    keywords: string[],
    anyOf: string[][],
    matchAll: boolean,
    from: string | undefined,
    limitations: MailSearchLimitation[],
    cause: unknown
  ): Promise<number[]> {
    console.warn(
      "[ImapProvider] server-side keyword search failed, scanning the window:",
      cause
    );

    const found = await client.search(window, { uid: true });
    const inWindow = (found || []).slice().sort((a, b) => b - a);
    const scanned = inWindow.slice(0, MAX_IMAP_SCAN_MESSAGES);

    // Which key the server choked on is not knowable from the rejection, so
    // every key that was re-applied locally is reported — both of them when a
    // search names keywords AND a sender, which the single entry this replaced
    // used to hide.
    //
    // The local pass is NOT the server pass done here: the server searches
    // Subject or body (`keywordClause`), the scan can only read the envelope it
    // fetched, so it matches Subject or From. A mail whose keyword appears only
    // in the body was found before the fall-back and is not found by it. That
    // is a recall difference, so it is reported rather than left implied by the
    // scan bound.
    const scannedNote =
      `Server rejected the search keys; matched locally over the newest ` +
      `${scanned.length} messages in the window, against Subject and From only ` +
      `— a match that appears solely in a message body is not found this way.`;
    if (keywords.length > 0) {
      limitations.push({ constraint: "keywords", handling: "scanned", detail: scannedNote });
    }
    if (anyOf.length > 0) {
      limitations.push({ constraint: "anyOf", handling: "scanned", detail: scannedNote });
    }
    if (from) {
      limitations.push({ constraint: "from", handling: "scanned", detail: scannedNote });
    }
    if (inWindow.length > scanned.length) {
      limitations.push({
        constraint: "dateWindow",
        handling: "scanned",
        detail: `Window holds ${inWindow.length} messages; only the newest ${MAX_IMAP_SCAN_MESSAGES} were scanned.`,
      });
    }
    if (scanned.length === 0) return [];

    const needles = keywords.map((k) => k.toLowerCase());
    const groups = anyOf.map((g) => g.map((k) => k.toLowerCase()));
    const sender = from?.toLowerCase();
    const matched: number[] = [];

    for await (const msg of client.fetch(
      scanned,
      { uid: true, envelope: true },
      { uid: true }
    )) {
      const uid = msg.uid;
      if (uid === undefined) continue;
      const subject = (msg.envelope?.subject || "").toLowerCase();
      const fromHeader = formatFrom(msg.envelope?.from).toLowerCase();
      // Same ALL/ANY split the server-side query makes: named keywords must all
      // hit, the invoice sweep needs one. NOT the same fields, though — the
      // server searches Subject or body, and an envelope fetch has no body to
      // search, so this matches Subject or From. Reported as a limitation.
      const hit = (k: string) => subject.includes(k) || fromHeader.includes(k);
      const keywordHit =
        needles.length === 0 || (matchAll ? needles.every(hit) : needles.some(hit));
      const groupsHit = groups.every((g) => g.some(hit));
      const senderHit = !sender || fromHeader.includes(sender);
      if (keywordHit && groupsHit && senderHit) matched.push(uid);
    }

    return matched.sort((a, b) => b - a);
  }

  async getMessage(ref: MailMessageRef): Promise<MailMessage> {
    const client = await this.connect();
    const uid = Number(ref.id);

    const msg = await client.fetchOne(
      String(uid),
      {
        uid: true,
        envelope: true,
        internalDate: true,
        bodyStructure: true,
      },
      { uid: true }
    );

    if (!msg) {
      throw new Error(`IMAP message not found for UID ${uid}`);
    }

    const envelope = msg.envelope;
    const internal =
      validDate(msg.internalDate) ?? validDate(envelope?.date) ?? new Date(0);

    return {
      id: String(msg.uid ?? uid),
      messageId: envelope?.messageId || `${this.config.mailbox}:${msg.uid ?? uid}`,
      from: formatFrom(envelope?.from),
      subject: envelope?.subject || "",
      date: internal,
      attachments: extractAttachments(msg.bodyStructure),
    };
  }

  async getAttachment(
    message: MailMessage,
    attachment: MailAttachment
  ): Promise<Buffer> {
    const client = await this.connect();
    const { content } = await client.download(
      String(Number(message.id)),
      attachment.attachmentId,
      { uid: true }
    );
    // download() resolves without content when the message or the part is gone.
    if (!content) {
      throw new Error(
        `IMAP attachment not found for UID ${message.id}, part ${attachment.attachmentId}`
      );
    }
    // imapflow already decodes the transfer-encoding on the stream.
    return streamToBuffer(content);
  }

  async getBody(ref: MailMessageRef): Promise<MailBody> {
    const client = await this.connect();
    const uid = Number(ref.id);

    const msg = await client.fetchOne(
      String(uid),
      { uid: true, bodyStructure: true },
      { uid: true }
    );
    if (!msg) {
      throw new Error(`IMAP message not found for UID ${uid}`);
    }

    const parts = findBodyParts(msg.bodyStructure);
    // imapflow decodes the transfer-encoding and converts text parts to UTF-8.
    const read = async (part: string | undefined): Promise<string | null> => {
      if (!part) return null;
      const { content } = await client.download(String(uid), part, { uid: true });
      // The structure just listed this part: no content means the message went
      // away in between, the same failure as not finding it above.
      if (!content) {
        throw new Error(`IMAP message not found for UID ${uid}, part ${part}`);
      }
      return (await streamToBuffer(content)).toString("utf-8");
    };

    // One connection, one command at a time.
    const html = await read(parts.html);
    const text = await read(parts.text);
    return { html, text };
  }

  async close(): Promise<void> {
    if (!this.client) return;
    try {
      await this.client.logout();
    } catch {
      // Best-effort: force-close the socket if a graceful logout fails.
      this.client.close();
    } finally {
      this.client = null;
    }
  }
}
