"use client";

import { useState, useEffect, useCallback, useMemo, useRef, type ReactNode } from "react";
import { format } from "date-fns";
import { useTranslations } from "next-intl";
import { fetchWithAuth } from "@/lib/api/fetch-with-auth";
import {
  Search,
  FileText,
  Image,
  Mail,
  HardDrive,
  Loader2,
  Paperclip,
  FileDown,
  AlertCircle,
  RefreshCw,
  ArrowRight,
  Globe,
  ExternalLink,
  ChevronDown,
  Upload,
  Undo2,
  CheckCircle2,
} from "lucide-react";
import { useDropzone, type FileRejection } from "react-dropzone";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { ScrollArea } from "@/components/ui/scroll-area";
import { Badge } from "@/components/ui/badge";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip";
import { ContentOverlay } from "@/components/ui/content-overlay";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { cn } from "@/lib/utils";
import { isPdfAttachment } from "@/lib/email-providers/interface";
import { termsFromQuery } from "@/functions/src/mail/search-terms";
import type { MailSearchTerms } from "@/functions/src/mail/provider";
import { ConnectResultRow } from "@/components/ui/connect-result-row";
import { isConnectCandidateFile, otherConnectionCount } from "@/lib/matching/connection-count";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  CONNECT_DATE_WINDOW_OPTIONS,
  CONNECT_SORT_OPTIONS,
  ConnectControls,
  ConnectSortMode,
  filesSearchNotice,
  filterConnectCandidates,
  rememberConnectControls,
  rememberedConnectControls,
  sortConnectCandidates,
} from "@/lib/matching/connect-candidate-order";
import { classifyFileStrict } from "@/lib/files/file-kind";
import { fileSearchMatches } from "@/functions/src/matching/fileSearch";
import {
  getMatchSourceLabel,
  heldBackKey,
  isSuggestedMatch,
} from "@/types/transaction-matching";
import { TaxFile } from "@/types/file";
import { toDateSafe } from "@/lib/utils";
import { FilePreview } from "./file-preview";
import { GmailAttachmentPreview } from "./gmail-attachment-preview";
import { usePartners } from "@/hooks/use-partners";
import { useEmailIntegrations } from "@/hooks/use-email-integrations";
import { useFiles, useTransactionFiles } from "@/hooks/use-files";
import { useFileMatching } from "@/hooks/use-file-matching";
import {
  uploadFile,
  UPLOAD_ACCEPTED_TYPES,
  UPLOAD_MAX_FILE_SIZE,
} from "@/lib/files/upload-file";
import {
  rejectedOutcome,
  unlinkBatch,
  uploadAndConnectBatch,
  type DroppedFileOutcome,
} from "@/lib/files/upload-and-connect";
import {
  attachableMailboxes,
  filterByMailbox,
  mailboxLabel,
  mailProviderLabel,
  mailTabState,
  showMailboxFilter,
} from "@/lib/mail/mailbox-selection";
import { useGmailSearchQueries, TypedSuggestion, SuggestionType } from "@/hooks/use-gmail-search-queries";
import { useAttachmentScoring } from "@/hooks/use-attachment-scoring";
import { addEmailDomainToPartner } from "@/lib/operations";
import { db } from "@/lib/firebase/config";
import { EmailMessage, EmailAttachment } from "@/types/email-integration";
import { Transaction } from "@/types/transaction";

import { useAuth } from "@/components/auth";
import { useBrowserExtensionStatus } from "@/hooks/use-browser-extension";
import { IntegrationStatusBanner } from "@/components/automations/integration-status-banner";

const RECEIPT_KEYWORDS = [
  "invoice",
  "rechnung",
  "receipt",
  "beleg",
  "quittung",
  "faktura",
  "bon",
  "bill",
];

/** Get display label for suggestion type */
function getSuggestionTypeLabel(type: SuggestionType): string {
  switch (type) {
    case "invoice_number": return "Inv#";
    case "company_name": return "Company";
    case "email_domain": return "Email";
    case "vat_id": return "VAT";
    case "iban": return "IBAN";
    case "pattern": return "Pattern";
    case "fallback": return "";
    default: return "";
  }
}

/** Get style for suggestion type label (left half) */
function getSuggestionTypeLabelStyle(type: SuggestionType, isActive: boolean): string {
  if (isActive) {
    return "bg-primary-foreground/20 text-primary-foreground";
  }
  switch (type) {
    case "invoice_number": return "bg-green-50 text-green-900";
    case "company_name": return "bg-blue-50 text-blue-900";
    case "email_domain": return "bg-purple-50 text-purple-900";
    case "vat_id": return "bg-orange-50 text-orange-900";
    case "iban": return "bg-amber-50 text-amber-900";
    case "pattern": return "bg-muted text-muted-foreground";
    default: return "bg-muted text-muted-foreground";
  }
}

const AUTH_ERROR_CODES = new Set([
  "AUTH_EXPIRED",
  "TOKEN_EXPIRED",
  "REAUTH_REQUIRED",
  "TOKENS_MISSING",
]);


function buildAmountVariants(amountCents?: number | null): string[] {
  if (amountCents == null) return [];
  const amount = Math.abs(amountCents) / 100;
  const fixed = amount.toFixed(2);
  const withComma = fixed.replace(".", ",");
  const en = new Intl.NumberFormat("en-US", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  }).format(amount);
  const de = new Intl.NumberFormat("de-DE", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  }).format(amount);

  return Array.from(new Set([fixed, withComma, en, de]));
}

function extractTokens(text?: string | null): string[] {
  if (!text) return [];
  return text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .split(/\s+/)
    .filter((token) => token.length >= 3);
}

function containsAny(haystack: string, needles: string[]): boolean {
  return needles.some((needle) => haystack.includes(needle));
}

function globMatch(pattern: string, text: string): boolean {
  if (!pattern || !text) return false;
  const normalizedText = text.toLowerCase();
  const normalizedPattern = pattern.toLowerCase();
  const regexPattern = normalizedPattern
    .replace(/[.+?^${}()|[\]\\]/g, "\\$&")
    .replace(/\*/g, ".*");

  try {
    return new RegExp(`^${regexPattern}$`).test(normalizedText);
  } catch {
    return false;
  }
}

function normalizeLocalPattern(pattern: string): string {
  return pattern
    .replace(/\*/g, " ")
    .replace(/[_-]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function extractEmailDomain(email?: string | null): string | null {
  if (!email) return null;
  const match = email.toLowerCase().match(/@([a-z0-9.-]+\.[a-z]{2,})/i);
  return match ? match[1] : null;
}

interface ConnectFileOverlayProps {
  open: boolean;
  onClose: () => void;
  onSelect: (
    fileId: string,
    sourceInfo?: {
      sourceType: "local" | "gmail";
      searchPattern?: string;
      gmailIntegrationId?: string;
      gmailIntegrationEmail?: string;
      mailMessageId?: string;
      gmailMessageFrom?: string;
      gmailMessageFromName?: string;
      resultType?: "local_file" | "gmail_attachment" | "gmail_html_invoice" | "gmail_invoice_link";
    }
  ) => Promise<void>;
  connectedFileIds?: string[];
  transaction?: Transaction | null;
  /**
   * A File to open with, selected and previewed on the Files tab: a
   * suggestion from the Transaction's detail panel, looked at before it is
   * accepted (#555).
   */
  initialFileId?: string | null;
}

interface EmailWithContent extends EmailMessage {
  integrationId: string;
  htmlBody?: string;
  textBody?: string;
  loadingContent?: boolean;
}

interface GmailAttachmentItem {
  key: string;
  attachment: EmailAttachment;
  message: EmailMessage;
  integrationId: string;
}

export function ConnectFileOverlay({
  open,
  onClose,
  onSelect,
  connectedFileIds = [],
  transaction,
  initialFileId = null,
}: ConnectFileOverlayProps) {
  const { userId } = useAuth();
  const t = useTranslations("connect");

  // Common state
  const [activeTab, setActiveTab] = useState<"files" | "gmail-attachments" | "email-to-pdf" | "browser">("files");
  const [searchQuery, setSearchQuery] = useState("");
  const [isConnecting, setIsConnecting] = useState(false);
  const hasTriedAutoSearch = useRef(false);
  const [strategyMode, setStrategyMode] = useState(false);
  const [strategyGmailMessageIds, setStrategyGmailMessageIds] = useState<Set<string>>(new Set());
  const [strategyEmailMessageIds, setStrategyEmailMessageIds] = useState<Set<string>>(new Set());
  const [strategyQueryByMessageId, setStrategyQueryByMessageId] = useState<Map<string, string>>(new Map());
  const [showAllSuggestions, setShowAllSuggestions] = useState(false);

  // Files tab state
  const [selectedFileId, setSelectedFileId] = useState<string | null>(null);
  // What the user typed into the search box, as opposed to the mail query the
  // window fills in on its own. Only this narrows the Files tab (#555): the
  // auto-filled query is a mailbox search, and gating the user's own Files on
  // it is how the File the matcher suggests went missing from this list.
  const [filesQuery, setFilesQuery] = useState("");

  // Gmail attachments tab state
  const [gmailMessages, setGmailMessages] = useState<EmailMessage[]>([]);
  const [selectedAttachmentKey, setSelectedAttachmentKey] = useState<string | null>(null);
  const [isSavingAttachment, setIsSavingAttachment] = useState(false);

  // Email to PDF tab state
  const [emails, setEmails] = useState<EmailWithContent[]>([]);
  const [selectedEmail, setSelectedEmail] = useState<EmailWithContent | null>(null);
  const [isConverting, setIsConverting] = useState(false);

  // Common loading/error state
  const [searchLoading, setSearchLoading] = useState(false);
  const [hasSearched, setHasSearched] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [lastSearchTerm, setLastSearchTerm] = useState<string | null>(null);
  const [gmailAuthIssues, setGmailAuthIssues] = useState<
    Record<string, { code: string; message: string }>
  >({});
  const [attachmentSignalsMap, setAttachmentSignalsMap] = useState<
    Map<string, { score: number; label: string | null; reasons: string[] }>
  >(new Map());
  const [emailSignalsMap, setEmailSignalsMap] = useState<
    Map<string, { score: number; label: string | null; reasons: string[] }>
  >(new Map());
  const [scoringLoading, setScoringLoading] = useState(false);

  // Hooks
  const { partners } = usePartners();
  const { scoreAttachments } = useAttachmentScoring();
  const { integrations } = useEmailIntegrations();
  const { status: browserExtensionStatus } = useBrowserExtensionStatus();
  // Every connected mailbox, whatever its Mail Provider (#245). Results from
  // all of them land in one list per tab, each row naming its mailbox.
  const mailIntegrations = useMemo(() => attachableMailboxes(integrations), [integrations]);
  const hasMailIntegration = mailIntegrations.length > 0;
  const mailState = mailTabState(mailIntegrations);
  const [mailboxFilterChoice, setMailboxFilter] = useState<string>("all");
  // A mailbox that has since gone away falls back to all of them.
  const mailboxFilter = mailIntegrations.some((m) => m.id === mailboxFilterChoice)
    ? mailboxFilterChoice
    : "all";
  const integrationLabels = useMemo(() => {
    const map = new Map<string, string>();
    for (const integration of integrations) {
      map.set(integration.id, mailboxLabel(integration));
    }
    return map;
  }, [integrations]);
  const integrationEmails = useMemo(() => {
    const map = new Map<string, string>();
    for (const integration of integrations) {
      if (integration.email) {
        map.set(integration.id, integration.email);
      }
    }
    return map;
  }, [integrations]);

  const transactionPartnerId = transaction?.partnerId ?? null;
  const partner = useMemo(
    () => (transactionPartnerId ? partners.find((p) => p.id === transactionPartnerId) : null),
    [partners, transactionPartnerId]
  );

  // Upload and connect, in one step (#246). The Connection goes through the
  // same connectFileToTransaction callable a picked File does; the upload is
  // the Files page's own uploader.
  const {
    connectFile: connectToTransaction,
    disconnectFile: unlinkFromTransaction,
  } = useTransactionFiles(open && transaction?.id ? transaction.id : null);
  const uploadCtx = useMemo(() => ({ db, userId: userId ?? "" }), [userId]);
  const [dropOutcomes, setDropOutcomes] = useState<DroppedFileOutcome[] | null>(null);
  const [isUploadingDrop, setIsUploadingDrop] = useState(false);
  const [isUndoingDrop, setIsUndoingDrop] = useState(false);

  // A new Transaction starts with no drop to report or undo.
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- resets local state when the shown item changes
    setDropOutcomes(null);
  }, [transaction?.id]);

  const handleDropFiles = useCallback(
    async (accepted: File[], rejections: FileRejection[]) => {
      if (!transaction?.id || !userId) return;
      // Rejected types and oversized Files are reported, never connected.
      const rejected = rejections.map((r) =>
        rejectedOutcome(
          r.file.name,
          r.errors[0]?.code === "file-too-large"
            ? "Larger than 10 MB"
            : "Not a PDF, JPG, PNG or WebP"
        )
      );
      if (accepted.length === 0) {
        setDropOutcomes(rejected);
        return;
      }
      setIsUploadingDrop(true);
      setDropOutcomes(null);
      try {
        const outcomes = await uploadAndConnectBatch(accepted, {
          transactionId: transaction.id,
          upload: (file) => uploadFile(uploadCtx, file),
          connect: (fileId) =>
            connectToTransaction(fileId, { sourceType: "local", resultType: "local_file" }),
        });
        setDropOutcomes([...outcomes, ...rejected]);
      } finally {
        setIsUploadingDrop(false);
      }
    },
    [transaction?.id, userId, uploadCtx, connectToTransaction]
  );

  const handleUndoDrop = useCallback(async () => {
    if (!dropOutcomes) return;
    setIsUndoingDrop(true);
    try {
      await unlinkBatch(dropOutcomes, (fileId) => unlinkFromTransaction(fileId));
      setDropOutcomes(null);
    } catch (err) {
      console.error("Failed to undo upload and connect:", err);
    } finally {
      setIsUndoingDrop(false);
    }
  }, [dropOutcomes, unlinkFromTransaction]);

  const {
    getRootProps: getDropRootProps,
    getInputProps: getDropInputProps,
    isDragActive: isDropActive,
    open: openFilePicker,
  } = useDropzone({
    onDrop: handleDropFiles,
    accept: UPLOAD_ACCEPTED_TYPES,
    maxSize: UPLOAD_MAX_FILE_SIZE,
    multiple: true,
    noClick: true,
    noKeyboard: true,
    // The pages under this overlay run their own drop zones; a drop here is
    // this overlay's alone.
    noDragEventsBubbling: true,
    disabled: !transaction?.id || isUploadingDrop,
  });

  const connectedByDrop = dropOutcomes?.filter((o) => o.status === "connected").length ?? 0;

  // AI suggestions - pass full transaction and partner, only enabled when overlay is open
  const { queries: suggestedQueries, suggestions: typedSuggestions, isLoading: suggestionsLoading } = useGmailSearchQueries({
    transaction,
    partner,
    enabled: open,
  });

  const suggestionPreviewLimit = 3;
  const typedSuggestionsToShow = showAllSuggestions ? typedSuggestions : typedSuggestions.slice(0, suggestionPreviewLimit);
  const suggestedQueriesToShow = showAllSuggestions ? suggestedQueries : suggestedQueries.slice(0, suggestionPreviewLimit);
  const showMoreTypedSuggestions = !showAllSuggestions && typedSuggestions.length > suggestionPreviewLimit;
  const showMoreSuggestedQueries = !showAllSuggestions && suggestedQueries.length > suggestionPreviewLimit;

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- collapses the suggestion list when it changes
    setShowAllSuggestions(false);
  }, [open, suggestionsLoading, typedSuggestions.length, suggestedQueries.length]);

  // === Files tab: the user's Files, ranked by the matcher (#555) ===
  //
  // Every connect-candidate File the client already holds, with the server's
  // Confidence attached where findFileMatchesForTransaction returned one.
  // Nothing about a File is sent to the server and nothing is scored here.
  const { files: allFiles, loading: filesLoading, copies } = useFiles();
  const filesById = useMemo(() => {
    const map = new Map<string, TaxFile>();
    for (const f of allFiles) map.set(f.id, f);
    return map;
  }, [allFiles]);

  const {
    matches: fileMatches,
    rejectedFileIds,
    hasLoaded: fileMatchesLoaded,
    isLoading: fileMatchesLoading,
    fetchMatches: fetchFileMatches,
    clearMatches: clearFileMatches,
  } = useFileMatching({ transactionId: open ? transaction?.id : null, limit: 100 });
  const fileMatchMap = useMemo(
    () => new Map(fileMatches.map((m) => [m.fileId, m])),
    [fileMatches]
  );

  // Ranked on open; a typed search goes to the server too, debounced, so a
  // File dated outside the window can still be scored and shown.
  const trimmedFilesQuery = filesQuery.trim();
  useEffect(() => {
    if (!open || !transaction?.id) return;
    const timer = setTimeout(
      () => fetchFileMatches(trimmedFilesQuery || undefined),
      trimmedFilesQuery ? 300 : 0
    );
    return () => clearTimeout(timer);
  }, [open, transaction?.id, trimmedFilesQuery, fetchFileMatches]);

  // The box can show a mailbox query that is not narrowing the Files tab;
  // the tab says so, with one click to narrow it by the box's text (#598).
  const filesNotice = filesSearchNotice(searchQuery, filesQuery);

  // Sort and chips, remembered apart from the Files-side window's (#244, #555).
  const [controls, setControlsState] = useState(rememberedFileControls);
  const updateControls = useCallback((patch: Partial<ConnectControls>) => {
    setControlsState((prev) => {
      const next = { ...prev, ...patch };
      rememberConnectControls(next, "files");
      return next;
    });
  }, []);
  const transactionDateMs = transaction?.date.toMillis() ?? null;

  const visibleFiles = useMemo(() => {
    const candidates = allFiles
      .filter((f) => {
        // Files connected elsewhere stay in, badged with their count (#241).
        // A Copy is never offered (#162): its original is the File to connect.
        if (!isConnectCandidateFile(f) || copies.has(f.id)) return false;
        // PDFs and images only. Some records carry no fileType (#248).
        const { isPdf, isImage } = classifyFileStrict(f.fileType);
        if (!isPdf && !isImage) return false;
        if (trimmedFilesQuery) return fileSearchMatches(f, trimmedFilesQuery).length > 0;
        // A Rejection of this pair, on either side, holds unless the user
        // searches: the search is the way back to a rejected File by hand.
        // Which pairs are rejected is the matcher's answer (#613).
        return !rejectedFileIds.has(f.id);
      })
      .map((f) => ({
        id: f.id,
        dateMs: toDateSafe(f.extractedDate)?.getTime() ?? null,
        partnerId: f.partnerId ?? null,
        file: f,
      }));
    const narrowed = filterConnectCandidates(candidates, {
      partnerId: controls.partnerOnly ? transactionPartnerId : null,
      dateWindowDays: controls.dateWindowDays,
      referenceDateMs: transactionDateMs,
    });
    return sortConnectCandidates(narrowed, controls.sort, {
      // Best match is the server's Confidence, never a local score.
      confidenceOf: (c) => fileMatchMap.get(c.id)?.confidence,
      referenceDateMs: transactionDateMs,
    }).map((c) => c.file);
  }, [
    allFiles,
    copies,
    trimmedFilesQuery,
    rejectedFileIds,
    controls,
    transactionPartnerId,
    transactionDateMs,
    fileMatchMap,
  ]);

  // The list renders once both the Files and the server's scores are in, so
  // a slow load never reads as "No files found".
  const filesTabLoading = filesLoading || !fileMatchesLoaded;
  const selectedFile = selectedFileId ? filesById.get(selectedFileId) ?? null : null;

  // Transaction date for sorting results by proximity
  const transactionDate = transaction?.date.toDate();

  // Flatten Gmail attachments - sorted by proximity to transaction date
  const allAttachments = useMemo(() => {
    const attachments: GmailAttachmentItem[] = [];
    for (const message of gmailMessages) {
      for (const attachment of message.attachments) {
        // Only show PDFs - images are usually logos/signatures, not receipts
        if (isPdfAttachment(attachment.mimeType, attachment.filename)) {
          attachments.push({
            key: `${message.messageId}-${attachment.attachmentId}`,
            attachment,
            message,
            integrationId: message.integrationId,
          });
        }
      }
    }
    return attachments.sort((a, b) => {
      // Likely receipts first
      if (a.attachment.isLikelyReceipt && !b.attachment.isLikelyReceipt) return -1;
      if (!a.attachment.isLikelyReceipt && b.attachment.isLikelyReceipt) return 1;
      // Then by proximity to transaction date (closest first)
      if (transactionDate) {
        const aDiff = Math.abs(a.message.date.getTime() - transactionDate.getTime());
        const bDiff = Math.abs(b.message.date.getTime() - transactionDate.getTime());
        return aDiff - bDiff;
      }
      // Fallback to newest first
      return b.message.date.getTime() - a.message.date.getTime();
    });
  }, [gmailMessages, transactionDate]);

  const selectedAttachment = useMemo(() => {
    if (!selectedAttachmentKey) return null;
    return allAttachments.find((a) => a.key === selectedAttachmentKey) || null;
  }, [allAttachments, selectedAttachmentKey]);

  // Email body content for SCORING comes from searchGmailCallable (message.bodyText)
  // For PREVIEW, htmlBody is fetched on-demand when user selects an email (handleSelectEmail)

  // Create a stable key for the attachments to score
  const attachmentsKey = useMemo(() => {
    if (allAttachments.length === 0) return "";
    return allAttachments.map((a) => a.key).join(",");
  }, [allAttachments]);

  // Track scoring debounce
  const scoringTimeoutRef = useRef<NodeJS.Timeout | null>(null);
  const lastScoredKeyRef = useRef<string>("");

  // Score attachments using the unified cloud function (debounced)
  useEffect(() => {
    if (allAttachments.length === 0) {
      // eslint-disable-next-line react-hooks/set-state-in-effect -- debounced scoring: with no attachments, clear the scores instead
      setAttachmentSignalsMap(new Map());
      return;
    }

    // Create a combined key for the current state
    const currentKey = `${attachmentsKey}-${transaction?.id}-${partner?.id}`;

    // Skip if we've already scored this exact combination
    if (currentKey === lastScoredKeyRef.current && attachmentSignalsMap.size > 0) {
      return;
    }

    // Clear any pending scoring
    if (scoringTimeoutRef.current) {
      clearTimeout(scoringTimeoutRef.current);
    }

    // Debounce scoring to batch email content updates
    scoringTimeoutRef.current = setTimeout(() => {
      setScoringLoading(true);
      lastScoredKeyRef.current = currentKey;

      // Prepare attachments with email content (bodyText comes from server search)
      const attachmentsToScore = allAttachments.map((item) => ({
        key: item.key,
        filename: item.attachment.filename,
        mimeType: item.attachment.mimeType,
        emailSubject: item.message.subject,
        emailFrom: item.message.from,
        emailSnippet: item.message.snippet,
        emailBodyText: item.message.bodyText || null,
        emailDate: item.message.date,
        integrationId: item.message.integrationId,
        classification: item.message.classification,
      }));

      scoreAttachments(
        attachmentsToScore,
        {
          id: transaction?.id,
          amount: transaction?.amount,
          date: transactionDate,
          name: transaction?.name,
          reference: transaction?.reference,
          partner: transaction?.partner,
        },
        partner
          ? {
              name: partner.name,
              emailDomains: partner.emailDomains,
              fileSourcePatterns: partner.fileSourcePatterns,
            }
          : null
      )
        .then((scores) => {
          // Build map from results
          const map = new Map<string, { score: number; label: string | null; reasons: string[] }>();
          for (const result of scores) {
            map.set(result.key, {
              score: result.score / 100, // Convert from percentage to 0-1 for compatibility
              label: result.label,
              reasons: result.reasons,
            });
          }
          setAttachmentSignalsMap(map);
        })
        .catch((error) => {
          console.error("[ConnectFileOverlay] Error scoring attachments:", error);
        })
        .finally(() => {
          setScoringLoading(false);
        });
    }, 300); // 300ms debounce

    return () => {
      if (scoringTimeoutRef.current) {
        clearTimeout(scoringTimeoutRef.current);
      }
    };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    // Use stable keys instead of objects to prevent infinite loops
    attachmentsKey,
    // Primitive values are stable
    partner?.name,
    partner?.id,
    transaction?.id,
    transaction?.amount,
    transaction?.name,
    transaction?.partner,
    transaction?.reference,
    transactionDate?.getTime(),
  ]);

  // Use the state-based signals map
  const attachmentSignals = attachmentSignalsMap;
  const emailSignals = emailSignalsMap;

  // Create stable key for emails to prevent infinite loops
  const emailsKey = useMemo(
    () => emails.map((e) => e.messageId).join(","),
    [emails]
  );

  // Score emails using the unified cloud function
  useEffect(() => {
    if (emails.length === 0 || !transaction) {
      // eslint-disable-next-line react-hooks/set-state-in-effect -- scoring: with no emails, clear the scores instead
      setEmailSignalsMap(new Map());
      return;
    }

    const emailsToScore = emails.map((email) => ({
      key: email.messageId,
      filename: `${email.subject}.pdf`,
      mimeType: "application/pdf",
      emailSubject: email.subject,
      emailFrom: email.from,
      emailSnippet: email.snippet,
      emailBodyText: email.bodyText || null,
      emailDate: email.date,
      integrationId: email.integrationId,
      classification: email.classification,
    }));

    scoreAttachments(
      emailsToScore,
      {
        id: transaction.id,
        amount: transaction.amount,
        date: transactionDate,
        name: transaction.name,
        reference: transaction.reference,
        partner: transaction.partner,
      },
      partner ? {
        name: partner.name,
        emailDomains: partner.emailDomains,
        fileSourcePatterns: partner.fileSourcePatterns,
      } : null
    ).then((scores) => {
      const map = new Map<string, { score: number; label: string | null; reasons: string[] }>();
      for (const result of scores) {
        map.set(result.key, {
          score: result.score / 100,
          label: result.label,
          reasons: result.reasons,
        });
      }
      setEmailSignalsMap(map);
    }).catch((error) => {
      console.error("[ConnectFileOverlay] Error scoring emails:", error);
    });
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    emailsKey,
    transaction?.id,
    transaction?.amount,
    transaction?.name,
    transaction?.partner,
    transaction?.reference,
    transactionDate?.getTime(),
    partner?.id,
    partner?.name,
  ]);

  const sortedAttachments = useMemo(() => {
    return [...allAttachments].sort((a, b) => {
      const aScore = attachmentSignals.get(a.key)?.score ?? 0;
      const bScore = attachmentSignals.get(b.key)?.score ?? 0;
      if (bScore !== aScore) return bScore - aScore;

      if (a.attachment.isLikelyReceipt && !b.attachment.isLikelyReceipt) return -1;
      if (!a.attachment.isLikelyReceipt && b.attachment.isLikelyReceipt) return 1;

      if (transactionDate) {
        const aDiff = Math.abs(a.message.date.getTime() - transactionDate.getTime());
        const bDiff = Math.abs(b.message.date.getTime() - transactionDate.getTime());
        return aDiff - bDiff;
      }

      return b.message.date.getTime() - a.message.date.getTime();
    });
  }, [allAttachments, attachmentSignals, transactionDate]);

  // Sort emails by score, then by proximity to transaction date
  const sortedEmails = useMemo(() => {
    return [...emails].sort((a, b) => {
      const aScore = emailSignals.get(a.messageId)?.score ?? 0;
      const bScore = emailSignals.get(b.messageId)?.score ?? 0;
      if (bScore !== aScore) return bScore - aScore;

      if (transactionDate) {
        const aDiff = Math.abs(a.date.getTime() - transactionDate.getTime());
        const bDiff = Math.abs(b.date.getTime() - transactionDate.getTime());
        return aDiff - bDiff;
      }

      return b.date.getTime() - a.date.getTime();
    });
  }, [emails, emailSignals, transactionDate]);

  // Best learned pattern
  const partnerFileSourcePatterns = partner?.fileSourcePatterns;
  const bestLearnedPattern = useMemo(() => {
    if (!partnerFileSourcePatterns?.length) return null;
    const sorted = [...partnerFileSourcePatterns].sort((a, b) => {
      if (b.usageCount !== a.usageCount) return b.usageCount - a.usageCount;
      return b.confidence - a.confidence;
    });
    return sorted[0];
  }, [partnerFileSourcePatterns]);

  // Simple search fallback
  const simpleSearch = useMemo(() => {
    const cleanText = (text: string) => {
      const cleaned = text
        .toLowerCase()
        .replace(/^(pp\*|sq\*|paypal\s*\*|ec\s+|sepa\s+)/i, "")
        .replace(/\.(com|de|at|ch|eu|net|org|io)(\/.*)?$/i, "")
        .replace(/\s+(gmbh|ag|inc|llc|ltd|sagt danke|marketplace|lastschrift|gutschrift|ab|bv|nv).*$/i, "")
        .replace(/\s+\d{4,}.*$/, "")
        .replace(/\d{6,}\*+\d+/g, "")
        .replace(/[*]{3,}/g, "")
        .replace(/[^a-z\s]/g, " ")
        .trim();
      const words = cleaned.split(/\s+/).filter((w) => w.length > 2);
      return words[0] || "";
    };

    const candidates = [
      partner?.name,
      transaction?.partner,
      transaction?.name,
      transaction?.reference,
    ].filter(Boolean);

    for (const text of candidates) {
      const cleaned = cleanText(text!);
      if (cleaned && cleaned.length >= 2) return cleaned;
    }
    return "";
  }, [partner?.name, transaction?.partner, transaction?.name, transaction?.reference]);

  const partnerStrategies = useMemo(() => {
    const patterns = partner?.fileSourcePatterns || [];
    if (patterns.length === 0) {
      return {
        hasStrategy: false,
        localPatterns: [],
        gmailPatterns: [],
        primaryQuery: "",
      };
    }

    const ranked = [...patterns].sort((a, b) => {
      if (b.usageCount !== a.usageCount) return b.usageCount - a.usageCount;
      return b.confidence - a.confidence;
    });

    const localPatterns = ranked
      .filter((pattern) => pattern.sourceType === "local")
      .map((pattern) => ({
        ...pattern,
        normalized: normalizeLocalPattern(pattern.pattern),
      }))
      .filter((pattern) => pattern.normalized.length > 0);

    const gmailPatterns = ranked.filter((pattern) => pattern.sourceType === "gmail");

    const primaryPattern = ranked[0];
    const primaryQuery = primaryPattern
      ? primaryPattern.sourceType === "local"
        ? normalizeLocalPattern(primaryPattern.pattern)
        : primaryPattern.pattern
      : "";

    return {
      hasStrategy: ranked.length > 0,
      localPatterns,
      gmailPatterns,
      primaryQuery,
    };
  }, [partner?.fileSourcePatterns]);

  const localStrategyMatchFileIds = useMemo(() => {
    if (!strategyMode || partnerStrategies.localPatterns.length === 0) {
      return new Set<string>();
    }
    const matches = new Set<string>();
    for (const file of visibleFiles) {
      const fileName = file.fileName.toLowerCase();
      for (const pattern of partnerStrategies.localPatterns) {
        if (
          globMatch(pattern.pattern, fileName) ||
          (pattern.normalized &&
            fileName.includes(pattern.normalized.toLowerCase()))
        ) {
          matches.add(file.id);
          break;
        }
      }
    }
    return matches;
  }, [strategyMode, visibleFiles, partnerStrategies.localPatterns]);

  const getLocalStrategyPattern = useCallback(
    (filename: string): string | null => {
      if (!strategyMode || partnerStrategies.localPatterns.length === 0) return null;
      const lowered = filename.toLowerCase();
      for (const pattern of partnerStrategies.localPatterns) {
        if (
          globMatch(pattern.pattern, lowered) ||
          (pattern.normalized && lowered.includes(pattern.normalized.toLowerCase()))
        ) {
          return pattern.pattern;
        }
      }
      return null;
    },
    [strategyMode, partnerStrategies.localPatterns]
  );

  const transactionName = transaction?.name;
  const transactionReference = transaction?.reference;
  /**
   * The searches one typed term is worth, each in provider-neutral terms (#240).
   *
   * Same variations the Gmail query strings used to spell — the term itself, the
   * term as a sender when it looks like a domain, and any invoice-number-shaped
   * token as an attachment filename — but stated so that a mailbox of any
   * provider can execute them. One search per variation, as before: they are
   * alternatives whose results are unioned, not one narrower search.
   */
  const buildSearchVariants = useCallback(
    (
      searchWith: string,
      includeTransactionTokens: boolean,
      suggested?: MailSearchTerms
    ): MailSearchTerms[] => {
    const variants: MailSearchTerms[] = [];
    const seen = new Set<string>();
    const addVariant = (terms: MailSearchTerms) => {
      if (Object.keys(terms).length === 0) return;
      const key = JSON.stringify(terms);
      if (seen.has(key)) return;
      seen.add(key);
      variants.push(terms);
    };

    // A suggestion arrives already lowered by the pattern layer that decided it
    // (#240), so its own terms lead — they are what the layer meant, not what
    // re-reading its label guesses. Usually they re-derive to the same thing and
    // dedupe away; where they do not (a bare domain the layer knows is a
    // sender), the label's readings still follow as alternatives.
    if (suggested) addVariant(suggested);

    if (searchWith) {
      // Lowered, not passed through: a user may still type `from:acme.com`, and
      // an operator has to become a term rather than reach a mailbox as text.
      addVariant(termsFromQuery(searchWith));
    }

    const isDomain = /^[a-z0-9.-]+\.[a-z]{2,}$/i.test(searchWith);
    const isEmail = /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(searchWith);
    const hasGmailOperator = searchWith.includes(":");

    if (!hasGmailOperator && (isDomain || isEmail)) {
      addVariant({ from: searchWith });
    }

    const tokenSources = [searchWith];
    if (includeTransactionTokens) {
      if (transactionName) tokenSources.push(transactionName);
      if (transactionReference) tokenSources.push(transactionReference);
    }

    const filenameTokens = new Set<string>();
    for (const source of tokenSources) {
      if (!/\d/.test(source)) continue;
      const normalizedSource = source.replace(/\s+/g, "");
      const patterns = [source, normalizedSource];
      for (const value of patterns) {
        const matches =
          value.match(/\b[A-Za-z]{0,5}-?\d{3,}(?:[./]\d+)?\b/g) || [];
        for (const match of matches) {
          const cleaned = match.replace(/[^A-Za-z0-9._-]/g, "");
          if (cleaned.length > 0) {
            filenameTokens.add(cleaned);
          }
        }
      }
    }

    for (const token of filenameTokens) {
      addVariant({ filenames: [token] });
    }

    return variants;
  }, [transactionName, transactionReference]);

  // Helper to search one mailbox for a specific set of terms
  const searchMail = useCallback(async (
    integration: { id: string },
    terms: MailSearchTerms,
    hasAttachments: boolean,
    expandThreads: boolean = false,
    limit: number = 20
  ): Promise<{
    messages: EmailMessage[];
    authIssue?: { integrationId: string; code: string; message: string };
  }> => {
    try {
      const response = await fetchWithAuth("/api/mail/search", {
        method: "POST",
        body: JSON.stringify({
          integrationId: integration.id,
          keywords: terms.keywords,
          anyOf: terms.anyOf,
          from: terms.from,
          filenames: terms.filenames,
          // Named here rather than spread out of `terms`: the wire field is
          // `hasAttachments`, the caller decides it per search, and letting the
          // term's own flag ride along would put two spellings of one
          // constraint in the same request.
          hasAttachments,
          limit,
          expandThreads,
        }),
      });
      if (!response.ok) {
        let errorData: { error?: string; code?: string } | null = null;
        try {
          errorData = await response.json();
        } catch {
          errorData = null;
        }

        if (response.status === 403 && errorData?.code && AUTH_ERROR_CODES.has(errorData.code)) {
          return {
            messages: [],
            authIssue: {
              integrationId: integration.id,
              code: errorData.code,
              message: errorData.error || "Reconnect this mailbox to search it.",
            },
          };
        }

        return { messages: [] };
      }
      const data = await response.json();
      return {
        messages: (data.messages || []).map((msg: EmailMessage & { date: string }) => ({
          ...msg,
          date: new Date(msg.date),
          integrationId: integration.id,
        })),
      };
    } catch {
      return { messages: [] };
    }
  }, []);

  // Deduplicate messages by messageId
  const dedupeMessages = (messages: EmailMessage[]): EmailMessage[] => {
    const seen = new Set<string>();
    return messages.filter((msg) => {
      if (seen.has(msg.messageId)) return false;
      seen.add(msg.messageId);
      return true;
    });
  };

  const runPartnerStrategySearch = useCallback(async () => {
    if (!transaction || !partnerStrategies.hasStrategy) return false;

    const primaryQuery = partnerStrategies.primaryQuery || simpleSearch || "";
    // A learned mail pattern is stored as it was written, in Gmail's dialect
    // ("from:amazon.de invoice"); the label keeps that text for the UI while the
    // search itself goes out as terms any mailbox can execute (#240).
    const gmailPatternQueries = partnerStrategies.gmailPatterns.map((pattern) => ({
      label: pattern.pattern,
      terms: termsFromQuery(pattern.pattern),
      integrationId: pattern.integrationId,
      resultType: pattern.resultType,
    }));
    const domainQueries = (partner?.emailDomains || []).map((domain) => ({
      // Still spelled `from:` — the label is what gets stored back as this
      // Partner's learned mail pattern when a hit is connected, and the store's
      // format is the written query the read path lowers again.
      label: `from:${domain}`,
      terms: { from: domain } as MailSearchTerms,
      integrationId: undefined,
      resultType: undefined,
    }));

    const allQueries = [...gmailPatternQueries, ...domainQueries].filter(
      (entry) => Object.keys(entry.terms).length > 0
    );

    setStrategyMode(true);
    setSearchQuery(primaryQuery);
    setLastSearchTerm(primaryQuery || null);
    setSearchLoading(true);
    setError(null);
    setHasSearched(true);
    setSelectedFileId(null);
    setSelectedAttachmentKey(null);
    setSelectedEmail(null);
    setGmailAuthIssues({});

    if (!hasMailIntegration || mailIntegrations.length === 0 || allQueries.length === 0) {
      setStrategyGmailMessageIds(new Set());
      setStrategyEmailMessageIds(new Set());
      setStrategyQueryByMessageId(new Map());
      setSearchLoading(false);
      return true;
    }

    try {
      const attachmentMessages: EmailMessage[] = [];
      const emailMessages: EmailMessage[] = [];
      const strategyMessageIds = new Set<string>();
      const strategyEmailIds = new Set<string>();
      const queryMap = new Map<string, string>();

      for (const entry of allQueries) {
        const targetIntegrations = entry.integrationId
          ? mailIntegrations.filter((integration) => integration.id === entry.integrationId)
          : mailIntegrations;

        for (const integration of targetIntegrations) {
          const shouldSearchAttachments =
            !entry.resultType || entry.resultType === "gmail_attachment";
          const shouldSearchEmails =
            entry.resultType === "gmail_html_invoice" ||
            entry.resultType === "gmail_invoice_link";

          let attachmentResult: { messages: EmailMessage[] } | null = null;
          if (shouldSearchAttachments) {
            attachmentResult = await searchMail(
              integration,
              entry.terms,
              true,
              true,
              50
            );
            for (const message of attachmentResult.messages) {
              attachmentMessages.push(message);
              strategyMessageIds.add(message.messageId);
              if (!queryMap.has(message.messageId)) {
                queryMap.set(message.messageId, entry.label);
              }
            }
          }

          const hasAnyAttachments = attachmentResult?.messages.some(
            (message) => message.attachments && message.attachments.length > 0
          );

          if (shouldSearchEmails || (!hasAnyAttachments && shouldSearchAttachments)) {
            const emailResult = await searchMail(
              integration,
              entry.terms,
              false,
              true,
              shouldSearchEmails ? 20 : 50
            );
            for (const message of emailResult.messages) {
              emailMessages.push(message);
              strategyEmailIds.add(message.messageId);
              if (!queryMap.has(message.messageId)) {
                queryMap.set(message.messageId, entry.label);
              }
            }
          }
        }
      }

      setGmailMessages(dedupeMessages(attachmentMessages));
      setEmails(dedupeMessages(emailMessages));
      setStrategyGmailMessageIds(strategyMessageIds);
      setStrategyEmailMessageIds(strategyEmailIds);
      setStrategyQueryByMessageId(queryMap);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Search failed");
    } finally {
      setSearchLoading(false);
    }

    return true;
  }, [
    transaction,
    partnerStrategies,
    partner?.emailDomains,
    simpleSearch,
    hasMailIntegration,
    mailIntegrations,
    searchMail,
  ]);

  // Track transaction ID to detect changes
  const lastTransactionIdRef = useRef<string | null>(null);

  // Reset state when overlay opens OR transaction changes
  useEffect(() => {
    if (!open) return;

    const transactionChanged = transaction?.id !== lastTransactionIdRef.current;
    lastTransactionIdRef.current = transaction?.id || null;

    if (transactionChanged) {
      setActiveTab("files");
      setSearchQuery("");
      setSelectedFileId(null);
      setGmailMessages([]);
      setSelectedAttachmentKey(null);
      setEmails([]);
      setSelectedEmail(null);
      setIsConnecting(false);
      setHasSearched(false);
      setError(null);
      hasTriedAutoSearch.current = false;
      setStrategyMode(false);
      setStrategyGmailMessageIds(new Set());
      setStrategyEmailMessageIds(new Set());
      setStrategyQueryByMessageId(new Map());
      setFilesQuery("");
      clearFileMatches();
    }

    // A suggestion opened from the detail panel arrives selected (#555).
    if (initialFileId) {
      // eslint-disable-next-line react-hooks/set-state-in-effect -- resets the overlay when it opens or the Transaction changes, and preselects a suggested File
      setActiveTab("files");
      setSelectedFileId(initialFileId);
    }
  }, [open, transaction?.id, initialFileId, clearFileMatches]);

  // Search handler - searches based on active tab
  const handleSearch = useCallback(async (
    query?: string,
    source: "auto" | "manual" = "manual",
    suggested?: MailSearchTerms
  ) => {
    const searchWith = query || searchQuery;
    if (!searchWith) return;

    if (source === "manual") {
      setStrategyMode(false);
      setStrategyGmailMessageIds(new Set());
      setStrategyEmailMessageIds(new Set());
      setStrategyQueryByMessageId(new Map());
    }

    setLastSearchTerm(searchWith);
    setSearchLoading(true);
    setError(null);
    setHasSearched(true);
    setSelectedFileId(null);
    setSelectedAttachmentKey(null);
    setSelectedEmail(null);
    setGmailAuthIssues({});

    try {
      // The Files tab is ranked by the matcher and narrowed only by what the
      // user types (#555); this searches the mailboxes.

      // Search Gmail if integrations available
      if (hasMailIntegration && mailIntegrations.length > 0) {
        // Build search variations to find more results
        // 1. The term itself (subject, body, ...)
        // 2. The term as a sender, when it looks like a domain or address
        // 3. Invoice-number-shaped tokens as attachment filenames
        const variants = buildSearchVariants(searchWith, source === "auto", suggested);

        // Search for attachments with all variations
        // expandThreads=true fetches all messages in matching threads for complete attachment coverage
        const attachmentResults = await Promise.all(
          mailIntegrations.flatMap((integration) =>
            variants.flatMap((terms) => [
              searchMail(integration, terms, true, true, 50),
              searchMail(integration, terms, false, true, 20),
            ])
          )
        );
        const attachmentMessages = attachmentResults.flatMap((result) => result.messages);
        setGmailMessages(dedupeMessages(attachmentMessages));

        // Search for emails with all variations
        // expandThreads=true ensures we see full thread context for email-to-PDF conversion
        const emailResults = await Promise.all(
          mailIntegrations.flatMap((integration) =>
            variants.map((terms) => searchMail(integration, terms, false, true, 20))
          )
        );
        const emailMessages = emailResults.flatMap((result) => result.messages);
        setEmails(dedupeMessages(emailMessages));

        const issueMap = new Map<string, { code: string; message: string }>();
        for (const result of [...attachmentResults, ...emailResults]) {
          if (result.authIssue && !issueMap.has(result.authIssue.integrationId)) {
            issueMap.set(result.authIssue.integrationId, {
              code: result.authIssue.code,
              message: result.authIssue.message,
            });
          }
        }
        setGmailAuthIssues(Object.fromEntries(issueMap));
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "Search failed");
    } finally {
      setSearchLoading(false);
    }
  }, [
    searchQuery,
    hasMailIntegration,
    mailIntegrations,
    searchMail,
    buildSearchVariants,
  ]);

  // Auto-search when transaction is ready
  useEffect(() => {
    if (!open || hasSearched || hasTriedAutoSearch.current) return;
    if (!transaction) return;
    // Wait for suggestions to finish loading before auto-searching
    if (suggestionsLoading) return;

    hasTriedAutoSearch.current = true;

    const runAutoSearch = async () => {
      const strategyApplied = await runPartnerStrategySearch();
      if (strategyApplied) return;

      // Priority: 1) First typed suggestion (sorted by effectiveness), 2) Learned pattern, 3) Simple search
      const queryToUse = typedSuggestions[0]?.query || suggestedQueries[0] || bestLearnedPattern?.pattern || simpleSearch;
      // Only the first branch carries terms of its own; the rest are bare text.
      const suggestedTerms = typedSuggestions[0]?.query ? typedSuggestions[0]?.terms : undefined;

      if (queryToUse) {
        setSearchQuery(queryToUse);
        setTimeout(() => handleSearch(queryToUse, "auto", suggestedTerms), 50);
      }
    };

    runAutoSearch();
  }, [
    open,
    hasSearched,
    transaction,
    typedSuggestions,
    suggestedQueries,
    suggestionsLoading,
    bestLearnedPattern,
    simpleSearch,
    runPartnerStrategySearch,
    handleSearch,
  ]);

  const handleKeyDown = useCallback((e: React.KeyboardEvent) => {
    if (e.key === "Enter") handleSearch(undefined, "manual");
  }, [handleSearch]);

  // Handle selecting a local file
  const handleSelectLocalFile = async () => {
    if (!selectedFile) return;

    setIsConnecting(true);
    try {
      const strategyPattern = getLocalStrategyPattern(selectedFile.fileName);
      const searchPattern = strategyPattern || trimmedFilesQuery || undefined;
      await onSelect(selectedFile.id, {
        sourceType: "local",
        searchPattern,
        resultType: "local_file",
      });
      onClose();
    } catch (error) {
      console.error("Failed to connect file:", error);
    } finally {
      setIsConnecting(false);
    }
  };

  const gmailAuthIssueList = useMemo(() => {
    if (Object.keys(gmailAuthIssues).length === 0) return [];
    return Object.entries(gmailAuthIssues).map(([integrationId, issue]) => {
      const integration = integrations.find((item) => item.id === integrationId);
      const providerLabel = mailProviderLabel(integration?.provider);
      return {
        integrationId,
        email: integration?.email || integration?.displayName || "Mailbox",
        providerLabel,
        message: issue.message,
      };
    });
  }, [gmailAuthIssues, integrations]);

  const transactionId = transaction?.id;
  const reconnectReturnTo = useMemo(() => {
    if (typeof window === "undefined") return "/settings/integrations";
    const pathname = window.location.pathname;
    const searchParams = new URLSearchParams(window.location.search);
    if (transactionId) {
      // Always set the current transaction ID (overwrite any stale ID from previous transaction)
      searchParams.set("id", transactionId);
      if (searchParams.get("connect") !== "true") {
        searchParams.set("connect", "true");
      }
    }
    return `${pathname}?${searchParams.toString()}`;
  }, [transactionId]);

  // Handle saving Gmail attachment
  const handleSaveAttachment = async () => {
    if (!selectedAttachment) return;

    setIsSavingAttachment(true);
    setError(null);

    try {
      const integrationEmail = integrationEmails.get(selectedAttachment.integrationId);
      const strategyPattern = strategyQueryByMessageId.get(selectedAttachment.message.messageId);
      const searchPattern = strategyPattern || lastSearchTerm || searchQuery || undefined;
      const response = await fetchWithAuth("/api/mail/attachment", {
        method: "POST",
        body: JSON.stringify({
          integrationId: selectedAttachment.integrationId,
          messageId: selectedAttachment.attachment.messageId,
          attachmentId: selectedAttachment.attachment.attachmentId,
          mimeType: selectedAttachment.attachment.mimeType,
          filename: selectedAttachment.attachment.filename,
          gmailMessageSubject: selectedAttachment.message.subject,
          gmailMessageFrom: selectedAttachment.message.from,
          gmailMessageFromName: selectedAttachment.message.fromName,
          searchPattern,
          resultType: "gmail_attachment",
        }),
      });

      if (!response.ok) {
        const errorData = await response.json();
        throw new Error(errorData.error || "Failed to save attachment");
      }

      const data = await response.json();
      await onSelect(data.fileId, {
        sourceType: "gmail",
        searchPattern,
        gmailIntegrationId: selectedAttachment.integrationId,
        gmailIntegrationEmail: integrationEmail,
        mailMessageId: selectedAttachment.attachment.messageId,
        gmailMessageFrom: selectedAttachment.message.from,
        gmailMessageFromName: selectedAttachment.message.fromName,
        resultType: "gmail_attachment",
      });

      const senderDomain = extractEmailDomain(selectedAttachment.message.from);
      if (partner && senderDomain && userId) {
        try {
          await addEmailDomainToPartner(partner.id, senderDomain);
        } catch (err) {
          console.error("Failed to learn email domain:", err);
        }
      }

      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to save attachment");
    } finally {
      setIsSavingAttachment(false);
    }
  };

  // Handle loading email content
  const handleSelectEmail = async (email: EmailWithContent) => {
    console.log("[ConnectFileOverlay] Selected email classification:", email.classification);
    setSelectedEmail(email);
    if (email.htmlBody || email.textBody) return;

    setEmails(prev => prev.map(e =>
      e.messageId === email.messageId ? { ...e, loadingContent: true } : e
    ));

    try {
      const response = await fetchWithAuth("/api/mail/email-content", {
        method: "POST",
        body: JSON.stringify({
          integrationId: email.integrationId,
          messageId: email.messageId,
        }),
      });

      if (!response.ok) throw new Error("Failed to load email");

      const data = await response.json();
      const updatedEmail = { ...email, htmlBody: data.htmlBody, textBody: data.textBody, loadingContent: false };

      setEmails(prev => prev.map(e => e.messageId === email.messageId ? updatedEmail : e));
      setSelectedEmail(updatedEmail);
    } catch (err) {
      console.error("Failed to load email content:", err);
      setEmails(prev => prev.map(e => e.messageId === email.messageId ? { ...e, loadingContent: false } : e));
    }
  };

  // Handle converting email to PDF
  const handleConvertToPdf = async () => {
    if (!selectedEmail) return;

    setIsConverting(true);
    setError(null);

    try {
      const integrationEmail = integrationEmails.get(selectedEmail.integrationId);
      const strategyPattern = strategyQueryByMessageId.get(selectedEmail.messageId);
      const searchPattern = strategyPattern || lastSearchTerm || searchQuery || undefined;
      const response = await fetchWithAuth("/api/mail/convert-to-pdf", {
        method: "POST",
        body: JSON.stringify({
          integrationId: selectedEmail.integrationId,
          messageId: selectedEmail.messageId,
          gmailMessageFrom: selectedEmail.from,
          gmailMessageFromName: selectedEmail.fromName,
          searchPattern,
        }),
      });

      if (!response.ok) {
        const errorData = await response.json();
        throw new Error(errorData.error || "Failed to convert email");
      }

      const data = await response.json();
      await onSelect(data.fileId, {
        sourceType: "gmail",
        searchPattern,
        gmailIntegrationId: selectedEmail.integrationId,
        gmailIntegrationEmail: integrationEmail,
        mailMessageId: selectedEmail.messageId,
        gmailMessageFrom: selectedEmail.from,
        gmailMessageFromName: selectedEmail.fromName,
        resultType: "gmail_html_invoice",
      });

      const senderDomain = extractEmailDomain(selectedEmail.from);
      if (partner && senderDomain && userId) {
        try {
          await addEmailDomainToPartner(partner.id, senderDomain);
        } catch (err) {
          console.error("Failed to learn email domain:", err);
        }
      }
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to convert email");
    } finally {
      setIsConverting(false);
    }
  };

  // Handle saving an email attachment from the selected email
  const handleSaveEmailAttachment = async (attachment: EmailAttachment) => {
    if (!selectedEmail) return;

    setIsConverting(true);
    setError(null);

    try {
      const integrationEmail = integrationEmails.get(selectedEmail.integrationId);
      const strategyPattern = strategyQueryByMessageId.get(selectedEmail.messageId);
      const searchPattern = strategyPattern || lastSearchTerm || searchQuery || undefined;
      const response = await fetchWithAuth("/api/mail/attachment", {
        method: "POST",
        body: JSON.stringify({
          integrationId: selectedEmail.integrationId,
          messageId: attachment.messageId,
          attachmentId: attachment.attachmentId,
          mimeType: attachment.mimeType,
          filename: attachment.filename,
          gmailMessageSubject: selectedEmail.subject,
          gmailMessageFrom: selectedEmail.from,
          gmailMessageFromName: selectedEmail.fromName,
          searchPattern,
          resultType: "gmail_attachment",
        }),
      });

      if (!response.ok) {
        const errorData = await response.json();
        throw new Error(errorData.error || "Failed to save attachment");
      }

      const data = await response.json();
      await onSelect(data.fileId, {
        sourceType: "gmail",
        searchPattern,
        gmailIntegrationId: selectedEmail.integrationId,
        gmailIntegrationEmail: integrationEmail,
        mailMessageId: selectedEmail.messageId,
        gmailMessageFrom: selectedEmail.from,
        gmailMessageFromName: selectedEmail.fromName,
        resultType: "gmail_attachment",
      });

      const senderDomain = extractEmailDomain(selectedEmail.from);
      if (partner && senderDomain && userId) {
        try {
          await addEmailDomainToPartner(partner.id, senderDomain);
        } catch (err) {
          console.error("Failed to learn email domain:", err);
        }
      }
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to save attachment");
    } finally {
      setIsConverting(false);
    }
  };

  const formatAmount = (amount: number | null | undefined, currency: string | null | undefined) => {
    if (amount == null) return null;
    return new Intl.NumberFormat("de-DE", { style: "currency", currency: currency || "EUR" }).format(amount / 100);
  };

  const isFileConnected = (fileId: string) => {
    return connectedFileIds.includes(fileId);
  };

  // Subtitle
  const subtitle = transaction ? (
    <>
      {format(transaction.date.toDate(), "MMM d, yyyy")} &middot;{" "}
      <span className={transaction.amount < 0 ? "text-amount-negative" : "text-amount-positive"}>
        {new Intl.NumberFormat("de-DE", { style: "currency", currency: transaction.currency }).format(transaction.amount / 100)}
      </span>
      {transaction.partner && ` · ${transaction.partner}`}
    </>
  ) : undefined;

  const loading = searchLoading || (activeTab === "files" && fileMatchesLoading);

  return (
    <TooltipProvider>
      <ContentOverlay open={open} onClose={onClose} title="Connect File to Transaction" subtitle={subtitle}>
      <div {...getDropRootProps({ className: "relative flex h-full" })}>
        <input {...getDropInputProps()} />
        {isDropActive && (
          <div className="absolute inset-0 z-50 bg-primary/10 border-2 border-dashed border-primary flex items-center justify-center pointer-events-none">
            <div className="bg-background rounded-lg p-6 shadow-lg text-center">
              <Upload className="h-12 w-12 mx-auto text-primary mb-2" />
              <p className="text-lg font-medium">Drop to upload and connect</p>
              <p className="text-sm text-muted-foreground">PDF, JPG, PNG or WebP up to 10 MB, several at once</p>
            </div>
          </div>
        )}
        {/* Left sidebar: Search + Tabs + Results */}
        <div className="@container w-[35%] min-w-[200px] max-w-[420px] shrink-0 border-r flex flex-col min-h-0 overflow-hidden">
          {/* Search section */}
          <div className="p-4 border-b space-y-3">
            {/* Search input with inline button */}
            <div className="relative flex gap-1.5">
              <div className="relative flex-1">
                <Search className="absolute left-3 top-1/2 -translate-y-1/2 h-4 w-4 text-muted-foreground" />
                <Input
                  placeholder="Search..."
                  value={searchQuery}
                  onChange={(e) => {
                    setSearchQuery(e.target.value);
                    setFilesQuery(e.target.value);
                  }}
                  onKeyDown={handleKeyDown}
                  className="pl-9"
                />
              </div>
              <Button
                variant="outline"
                size="icon"
                onClick={() => handleSearch(undefined, "manual")}
                disabled={loading}
                className="shrink-0"
              >
                {loading ? <Loader2 className="h-4 w-4 animate-spin" /> : <ArrowRight className="h-4 w-4" />}
              </Button>
            </div>

            {/* AI suggestions - shown below search input */}
            {suggestionsLoading ? (
              <div className="flex items-center gap-2 text-sm text-muted-foreground">
                <Loader2 className="h-4 w-4 animate-spin" />
                <span>Generating suggestions...</span>
              </div>
            ) : typedSuggestions.length > 0 ? (
              <div className="space-y-2">
                <div className="flex flex-wrap gap-1.5">
                  {typedSuggestionsToShow.map((suggestion, idx) => {
                    const typeLabel = getSuggestionTypeLabel(suggestion.type);
                    const isActive = searchQuery === suggestion.query;

                    return (
                      <button
                        key={idx}
                        type="button"
                        onClick={() => {
                          setSearchQuery(suggestion.query);
                          handleSearch(suggestion.query, "manual", suggestion.terms);
                        }}
                        className={cn(
                          "inline-flex items-stretch rounded-md text-xs font-medium transition-colors overflow-hidden border",
                          isActive
                            ? "bg-primary text-primary-foreground border-primary"
                            : "bg-background border-input hover:bg-accent hover:text-accent-foreground"
                        )}
                      >
                        {typeLabel && (
                          <span
                            className={cn(
                              "px-1.5 py-0.5 text-[10px] font-semibold flex items-center",
                              getSuggestionTypeLabelStyle(suggestion.type, isActive)
                            )}
                          >
                            {typeLabel}
                          </span>
                        )}
                        <span className="px-2 py-0.5">{suggestion.query}</span>
                      </button>
                    );
                  })}
                </div>
                {showMoreTypedSuggestions && (
                  <span className="text-sm flex-1 min-w-0">
                    <button
                      type="button"
                      className="inline-flex items-center gap-1 text-sm text-muted-foreground hover:text-foreground transition-colors"
                      onClick={() => setShowAllSuggestions(true)}
                    >
                      Show more
                      <ChevronDown className="h-3 w-3" aria-hidden="true" />
                    </button>
                  </span>
                )}
              </div>
            ) : suggestedQueries.length > 0 ? (
              // Fallback to plain queries if no typed suggestions
              <div className="space-y-2">
                <div className="flex flex-wrap gap-1.5">
                  {suggestedQueriesToShow.map((query, idx) => (
                    <Badge
                      key={idx}
                      variant={searchQuery === query ? "default" : "outline"}
                      className={cn(
                        "cursor-pointer hover:bg-primary/10 transition-colors",
                        searchQuery === query && "bg-primary text-primary-foreground"
                      )}
                      onClick={() => {
                        setSearchQuery(query);
                        handleSearch(query, "manual");
                      }}
                    >
                      {query}
                    </Badge>
                  ))}
                </div>
                {showMoreSuggestedQueries && (
                  <span className="text-sm flex-1 min-w-0">
                    <button
                      type="button"
                      className="inline-flex items-center gap-1 text-sm text-muted-foreground hover:text-foreground transition-colors"
                      onClick={() => setShowAllSuggestions(true)}
                    >
                      Show more
                      <ChevronDown className="h-3 w-3" aria-hidden="true" />
                    </button>
                  </span>
                )}
              </div>
            ) : null}
          </div>

          {/* Error */}
          {error && (
            <div className="px-4 py-2 text-sm text-red-600 bg-red-50 border-b">
              {error}
            </div>
          )}

          {/* Tabs */}
          <Tabs value={activeTab} onValueChange={(v) => setActiveTab(v as typeof activeTab)} className="flex flex-col flex-1 min-h-0 min-w-0 overflow-hidden">
            <TabsList className="h-10 w-full grid grid-cols-4 rounded-none border-b shrink-0">
              <Tooltip>
                <TooltipTrigger asChild>
                  <TabsTrigger
                    value="files"
                    aria-label="Files"
                    title="Files"
                    className="gap-1 text-xs px-1 @min-[340px]:px-2 border border-transparent text-muted-foreground hover:text-foreground hover:bg-muted aria-[selected=true]:border-transparent aria-[selected=true]:bg-primary/10 aria-[selected=true]:text-primary aria-[selected=true]:shadow-none"
                  >
                    <HardDrive className="h-3.5 w-3.5 shrink-0" />
                    <span className="hidden @min-[340px]:inline">Files</span>
                    {!filesTabLoading && visibleFiles.length > 0 && (
                      <span className="text-[10px] text-muted-foreground">({visibleFiles.length})</span>
                    )}
                  </TabsTrigger>
                </TooltipTrigger>
                <TooltipContent side="bottom">Files</TooltipContent>
              </Tooltip>
              <Tooltip>
                <TooltipTrigger asChild>
                  <TabsTrigger
                    value="gmail-attachments"
                    aria-label="Mail attachments"
                    title="Mail attachments"
                    className="gap-1 text-xs px-1 @min-[340px]:px-2 border border-transparent text-muted-foreground hover:text-foreground hover:bg-muted aria-[selected=true]:border-transparent aria-[selected=true]:bg-primary/10 aria-[selected=true]:text-primary aria-[selected=true]:shadow-none"
                  >
                    <Paperclip className="h-3.5 w-3.5 shrink-0" />
                    <span className="hidden @min-[340px]:inline">Attach</span>
                    {hasSearched && allAttachments.length > 0 && (
                      <span className="text-[10px] text-muted-foreground">({allAttachments.length})</span>
                    )}
                  </TabsTrigger>
                </TooltipTrigger>
                <TooltipContent side="bottom">Mail attachments</TooltipContent>
              </Tooltip>
              <Tooltip>
                <TooltipTrigger asChild>
                  <TabsTrigger
                    value="email-to-pdf"
                    aria-label="Mail to PDF"
                    title="Mail to PDF"
                    className="gap-1 text-xs px-1 @min-[340px]:px-2 border border-transparent text-muted-foreground hover:text-foreground hover:bg-muted aria-[selected=true]:border-transparent aria-[selected=true]:bg-primary/10 aria-[selected=true]:text-primary aria-[selected=true]:shadow-none"
                  >
                    <Mail className="h-3.5 w-3.5 shrink-0" />
                    <span className="hidden @min-[340px]:inline">To PDF</span>
                    {hasSearched && sortedEmails.length > 0 && (
                      <span className="text-[10px] text-muted-foreground">({sortedEmails.length})</span>
                    )}
                  </TabsTrigger>
                </TooltipTrigger>
                <TooltipContent side="bottom">Mail to PDF</TooltipContent>
              </Tooltip>
              <Tooltip>
                <TooltipTrigger asChild>
                  <TabsTrigger
                    value="browser"
                    aria-label="Browser"
                    title="Browser"
                    className="gap-1 text-xs px-1 @min-[340px]:px-2 border border-transparent text-muted-foreground hover:text-foreground hover:bg-muted aria-[selected=true]:border-transparent aria-[selected=true]:bg-primary/10 aria-[selected=true]:text-primary aria-[selected=true]:shadow-none"
                  >
                    <Globe className="h-3.5 w-3.5 shrink-0" />
                    <span className="hidden @min-[340px]:inline">Browser</span>
                    {partner?.browserRecipes && partner.browserRecipes.length > 0 && (
                      <span className="text-[10px] text-muted-foreground">({partner.browserRecipes.length})</span>
                    )}
                  </TabsTrigger>
                </TooltipTrigger>
                <TooltipContent side="bottom">Browser</TooltipContent>
              </Tooltip>
            </TabsList>

            {/* Mailbox filter (#245): only once there is more than one mailbox */}
            {showMailboxFilter(mailIntegrations) &&
              (activeTab === "gmail-attachments" || activeTab === "email-to-pdf") && (
                <div className="px-3 py-2 border-b flex flex-wrap items-center gap-1.5 shrink-0">
                  <span className="text-xs text-muted-foreground">Mailbox</span>
                  {[{ id: "all", label: "All" }, ...mailIntegrations.map((m) => ({ id: m.id, label: mailboxLabel(m) }))].map(
                    (option) => {
                      const active = mailboxFilter === option.id;
                      return (
                        <Button
                          key={option.id}
                          type="button"
                          size="sm"
                          variant={active ? "default" : "outline"}
                          className="h-6 px-2 text-xs rounded-full max-w-[180px] truncate"
                          aria-pressed={active}
                          onClick={() => setMailboxFilter(option.id)}
                        >
                          {option.label}
                        </Button>
                      );
                    }
                  )}
                </div>
              )}

            {gmailAuthIssueList.length > 0 && (
              <div className="px-4 py-2 text-xs text-amber-700 bg-amber-50 border-b flex items-start gap-2">
                <AlertCircle className="h-4 w-4 mt-0.5" />
                <div className="flex-1">
                  <p className="font-medium">Reconnect Search Integration</p>
                  <div className="mt-2 flex flex-wrap gap-2">
                    {gmailAuthIssueList.map((issue) => (
                      <Button
                        key={issue.integrationId}
                        variant="outline"
                        size="sm"
                        className="h-7 px-3 border-amber-200 text-amber-700 hover:bg-amber-100"
                        asChild
                      >
                        <a
                          href={`/integrations/${issue.integrationId}?toggleReconnect=true&returnTo=${encodeURIComponent(reconnectReturnTo)}`}
                        >
                          <RefreshCw className="h-3 w-3 mr-1" />
                          {issue.providerLabel}: {issue.email}
                        </a>
                      </Button>
                    ))}
                  </div>
                </div>
              </div>
            )}

            {/* Files Tab Results */}
            <TabsContent value="files" className="flex-1 min-h-0 mt-0 data-[state=inactive]:hidden overflow-hidden flex flex-col" forceMount>
              {/* Sort and chips (#555), the Files-side window's (#244) */}
              <div className="px-3 py-2 border-b space-y-2 shrink-0">
                <div className="flex items-center gap-2">
                  <span className="text-xs text-muted-foreground shrink-0">{t("sort.label")}</span>
                  <Select
                    value={controls.sort}
                    onValueChange={(value) => updateControls({ sort: value as ConnectSortMode })}
                  >
                    <SelectTrigger className="h-8 text-xs" aria-label={t("sort.aria")}>
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      {CONNECT_SORT_OPTIONS.map((option) => (
                        <SelectItem key={option.value} value={option.value} className="text-xs">
                          {t(SORT_LABEL_KEYS[option.value])}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>
                <div className="flex flex-wrap items-center gap-1.5">
                  {transactionPartnerId && (
                    <Button
                      type="button"
                      size="sm"
                      variant={controls.partnerOnly ? "default" : "outline"}
                      className="h-6 px-2 text-xs rounded-full"
                      aria-pressed={controls.partnerOnly}
                      onClick={() => updateControls({ partnerOnly: !controls.partnerOnly })}
                    >
                      {t("partnerOnly")}
                    </Button>
                  )}
                  {CONNECT_DATE_WINDOW_OPTIONS.map((option) => {
                    const active = controls.dateWindowDays === option.value;
                    return (
                      <Button
                        key={option.label}
                        type="button"
                        size="sm"
                        variant={active ? "default" : "outline"}
                        className="h-6 px-2 text-xs rounded-full"
                        aria-pressed={active}
                        onClick={() => updateControls({ dateWindowDays: option.value })}
                      >
                        {t(dateWindowLabelKey(option.value))}
                      </Button>
                    );
                  })}
                </div>
              </div>
              {filesNotice && (
                <div className="px-3 py-1.5 border-b shrink-0 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-muted-foreground">
                  <span className="min-w-0 break-words">
                    {filesNotice.kind === "notApplied"
                      ? t("files.searchNotApplied")
                      : t("files.narrowedBy", { query: filesNotice.filesQuery })}
                  </span>
                  <Button
                    type="button"
                    variant="link"
                    size="sm"
                    className="h-auto p-0 text-xs min-w-0 whitespace-normal text-left"
                    onClick={() => setFilesQuery(searchQuery)}
                  >
                    {t("files.applySearch", { query: filesNotice.boxQuery })}
                  </Button>
                </div>
              )}
              <ScrollArea className="flex-1 min-h-0 w-full">
                {filesTabLoading ? (
                  <div className="p-8 text-center text-muted-foreground">
                    <Loader2 className="h-6 w-6 mx-auto mb-2 animate-spin" />
                    <p className="text-sm">{t("files.loading")}</p>
                  </div>
                ) : visibleFiles.length === 0 ? (
                  <div className="p-8 text-center text-muted-foreground">
                    <FileText className="h-8 w-8 mx-auto mb-2 opacity-30" />
                    <p className="text-sm">{t(emptyFilesKey(trimmedFilesQuery, controls))}</p>
                  </div>
                ) : (
                  <div className="p-2 space-y-1 overflow-hidden">
                    {visibleFiles.map((file) => {
                      const match = fileMatchMap.get(file.id);
                      const isPdf = classifyFileStrict(file.fileType).isPdf;
                      const isStrategyMatch = localStrategyMatchFileIds.has(file.id);
                      const isSuggested = match !== undefined && isSuggestedMatch(match);
                      const fileDate = toDateSafe(file.extractedDate);
                      const matchedFields = trimmedFilesQuery
                        ? fileSearchMatches(file, trimmedFilesQuery)
                        : [];

                      return (
                        <ConnectResultRow
                          key={file.id}
                          id={file.id}
                          title={file.fileName}
                          date={fileDate ? format(fileDate, "MMM d, yyyy") : undefined}
                          amount={formatAmount(file.extractedAmount, file.extractedCurrency) ?? undefined}
                          subtitle={file.extractedPartner ?? undefined}
                          icon={
                            <div className="flex-shrink-0 w-10 h-10 rounded bg-muted flex items-center justify-center">
                              {isPdf ? <FileText className="h-5 w-5 text-red-500" /> : <Image className="h-5 w-5 text-blue-500" />}
                            </div>
                          }
                          isSelected={selectedFileId === file.id}
                          isConnected={isFileConnected(file.id)}
                          // Connections to Transactions other than this one (#241).
                          // A count only: a split payment puts one File on two.
                          connectionCount={otherConnectionCount(file.transactionIds, transaction?.id)}
                          connectionNoun="Transaction"
                          isHighlighted={isStrategyMatch || isSuggested}
                          highlightVariant={isStrategyMatch ? "strategy" : "suggestion"}
                          confidence={match?.confidence}
                          // A search shows held-back pairs too, marked (#613).
                          labelBadge={match?.hidden ? t(heldBackKey(match.hidden)) : undefined}
                          matchSignals={
                            match?.matchSources.length
                              ? match.matchSources.map((source) => getMatchSourceLabel(source, match.breakdown?.platform))
                              : matchedFields.length
                              ? [t("files.matched", { fields: matchedFields.join(", ") })]
                              : undefined
                          }
                          onClick={() => setSelectedFileId(file.id)}
                        />
                      );
                    })}
                  </div>
                )}
              </ScrollArea>
            </TabsContent>

            {/* Gmail Attachments Tab Results */}
            <TabsContent value="gmail-attachments" className="flex-1 min-h-0 mt-0 data-[state=inactive]:hidden overflow-hidden" forceMount>
              <ScrollArea className="h-full w-full">
                {mailState !== "ready" ? (
                  <MailTabEmptyState
                    state={mailState}
                    mailboxes={mailIntegrations}
                    icon={<Paperclip className="h-8 w-8 mx-auto mb-2 opacity-30" />}
                    purpose="search mail attachments"
                  />
                ) : !hasSearched ? (
                  <div className="p-8 text-center text-muted-foreground">
                    <Paperclip className="h-8 w-8 mx-auto mb-2 opacity-30" />
                    <p className="text-sm">Search for attachments</p>
                  </div>
                ) : allAttachments.length === 0 && !loading ? (
                  <div className="p-8 text-center text-muted-foreground">
                    <Paperclip className="h-8 w-8 mx-auto mb-2 opacity-30" />
                    <p className="text-sm">No attachments found</p>
                  </div>
                ) : (
                  <div className="p-2 space-y-1 overflow-hidden">
                    {filterByMailbox(sortedAttachments, mailboxFilter).map((item) => {
                      const isSelected = selectedAttachmentKey === item.key;
                      const isPdf =
                        item.attachment.mimeType === "application/pdf" ||
                        (item.attachment.mimeType === "application/octet-stream" &&
                          item.attachment.filename.toLowerCase().endsWith(".pdf"));
                      const isStrategyMatch =
                        strategyMode &&
                        strategyGmailMessageIds.has(item.message.messageId);
                      const signal = attachmentSignals.get(item.key);
                      const confidence = signal ? Math.round(signal.score * 100) : null;

                      // Build classification badges from message classification
                      const classificationBadges: Array<{ type: "receipt" | "link" | "pdf"; keywords?: string[] }> = [];
                      if (item.message.classification) {
                        if (item.message.classification.hasPdfAttachment) {
                          classificationBadges.push({ type: "pdf" });
                        }
                        if (item.message.classification.possibleMailInvoice) {
                          classificationBadges.push({
                            type: "receipt",
                            keywords: item.message.classification.matchedKeywords,
                          });
                        }
                        if (item.message.classification.possibleInvoiceLink) {
                          classificationBadges.push({
                            type: "link",
                            keywords: item.message.classification.matchedKeywords,
                          });
                        }
                      }

                      return (
                        <ConnectResultRow
                          key={item.key}
                          id={item.key}
                          title={item.attachment.filename}
                          subtitle={item.message.fromName || item.message.from}
                          secondarySubtitle={integrationLabels.get(item.message.integrationId) || "Mailbox"}
                          date={format(item.message.date, "MMM d, yyyy")}
                          meta={`${Math.round(item.attachment.size / 1024)} KB`}
                          labelBadge={signal?.label ?? undefined}
                          icon={
                            <div className="h-10 w-10 rounded bg-muted flex items-center justify-center flex-shrink-0">
                              {isPdf ? <FileText className="h-5 w-5 text-red-500" /> : <Image className="h-5 w-5 text-blue-500" />}
                            </div>
                          }
                          isSelected={isSelected}
                          isHighlighted={isStrategyMatch}
                          highlightVariant="strategy"
                          confidence={confidence !== null && confidence > 0 ? confidence : undefined}
                          matchSignals={signal?.reasons}
                          classificationBadges={classificationBadges}
                          onClick={() => setSelectedAttachmentKey(item.key)}
                        />
                      );
                    })}
                  </div>
                )}
              </ScrollArea>
            </TabsContent>

            {/* Email to PDF Tab Results */}
            <TabsContent value="email-to-pdf" className="flex-1 min-h-0 mt-0 data-[state=inactive]:hidden overflow-hidden" forceMount>
              <ScrollArea className="h-full w-full">
                {mailState !== "ready" ? (
                  <MailTabEmptyState
                    state={mailState}
                    mailboxes={mailIntegrations}
                    icon={<Mail className="h-8 w-8 mx-auto mb-2 opacity-30" />}
                    purpose="turn a mail into a PDF"
                  />
                ) : !hasSearched ? (
                  <div className="p-8 text-center text-muted-foreground">
                    <Mail className="h-8 w-8 mx-auto mb-2 opacity-30" />
                    <p className="text-sm">Search for emails</p>
                  </div>
                ) : sortedEmails.length === 0 && !loading ? (
                  <div className="p-8 text-center text-muted-foreground">
                    <Mail className="h-8 w-8 mx-auto mb-2 opacity-30" />
                    <p className="text-sm">No emails found</p>
                  </div>
                ) : (
                  <div className="p-2 space-y-1 overflow-hidden">
                    {filterByMailbox(sortedEmails, mailboxFilter).map((email) => {
                      const isSelected = selectedEmail?.messageId === email.messageId;
                      const isStrategyMatch =
                        strategyMode && strategyEmailMessageIds.has(email.messageId);
                      const signal = emailSignals.get(email.messageId);
                      const confidence = signal ? Math.round(signal.score * 100) : null;

                      // Build classification badges from email classification
                      const classificationBadges: Array<{ type: "receipt" | "link" | "pdf"; keywords?: string[] }> = [];
                      if (email.classification) {
                        if (email.classification.hasPdfAttachment) {
                          classificationBadges.push({ type: "pdf" });
                        }
                        if (email.classification.possibleMailInvoice) {
                          classificationBadges.push({
                            type: "receipt",
                            keywords: email.classification.matchedKeywords,
                          });
                        }
                        if (email.classification.possibleInvoiceLink) {
                          classificationBadges.push({
                            type: "link",
                            keywords: email.classification.matchedKeywords,
                          });
                        }
                      }

                      return (
                        <ConnectResultRow
                          key={email.messageId}
                          id={email.messageId}
                          title={email.subject}
                          subtitle={email.fromName || email.from}
                          secondarySubtitle={integrationLabels.get(email.integrationId) || "Mailbox"}
                          date={format(email.date, "MMM d, yyyy")}
                          labelBadge={signal?.label ?? undefined}
                          icon={
                            <div className="h-10 w-10 rounded bg-muted flex items-center justify-center flex-shrink-0">
                              <Mail className="h-5 w-5 text-muted-foreground" />
                            </div>
                          }
                          isSelected={isSelected}
                          isHighlighted={isStrategyMatch}
                          highlightVariant="strategy"
                          confidence={confidence !== null && confidence > 0 ? confidence : undefined}
                          matchSignals={signal?.reasons}
                          classificationBadges={classificationBadges}
                          onClick={() => handleSelectEmail(email)}
                        />
                      );
                    })}
                  </div>
                )}
              </ScrollArea>
            </TabsContent>

            {/* Browser Tab - Invoice Sources */}
            <TabsContent value="browser" className="flex-1 min-h-0 mt-0 data-[state=inactive]:hidden overflow-hidden" forceMount>
              <ScrollArea className="h-full w-full">
                {browserExtensionStatus === "not_installed" ? (
                  <div className="p-6 space-y-4">
                    <IntegrationStatusBanner
                      integration={{
                        id: "browser",
                        displayName: "Browser Extension",
                        isConnected: false,
                        needsReauth: false,
                      }}
                    />
                    <div className="text-center text-muted-foreground">
                      <Globe className="h-8 w-8 mx-auto mb-2 opacity-30" />
                      <p className="text-sm">Install the extension to collect invoices from partner websites</p>
                    </div>
                  </div>
                ) : browserExtensionStatus === "checking" ? (
                  <div className="p-8 text-center text-muted-foreground">
                    <Loader2 className="h-8 w-8 mx-auto mb-2 animate-spin opacity-30" />
                    <p className="text-sm">Checking extension status...</p>
                  </div>
                ) : !partner ? (
                  <div className="p-8 text-center text-muted-foreground">
                    <Globe className="h-8 w-8 mx-auto mb-2 opacity-30" />
                    <p className="text-sm">Assign a partner first</p>
                    <p className="text-xs mt-1">Invoice sources are configured per partner</p>
                  </div>
                ) : !partner.browserRecipes || partner.browserRecipes.length === 0 ? (
                  <div className="p-8 text-center text-muted-foreground">
                    <Globe className="h-8 w-8 mx-auto mb-2 opacity-30" />
                    <p className="text-sm font-medium mb-2">No Browser Automations</p>
                    <p className="text-xs mb-4">
                      Configure browser automations for {partner.name} to collect invoices from their website.
                    </p>
                    <Button variant="outline" size="sm" asChild>
                      <a href={`/partners?id=${partner.id}`}>
                        <ExternalLink className="h-3.5 w-3.5 mr-1.5" />
                        Configure Sources
                      </a>
                    </Button>
                  </div>
                ) : (
                  <div className="p-2 space-y-2">
                    {partner.browserRecipes.map((recipe) => (
                      <div
                        key={recipe.id}
                        className="flex items-start gap-3 p-3 rounded-md border bg-card hover:bg-muted/50 transition-colors"
                      >
                        <div className="h-10 w-10 rounded bg-muted flex items-center justify-center flex-shrink-0">
                          <Globe className="h-5 w-5 text-muted-foreground" />
                        </div>
                        <div className="flex-1 min-w-0 overflow-hidden">
                          <p className="text-sm font-medium truncate">{recipe.label || recipe.domain}</p>
                          <p className="text-xs text-muted-foreground truncate">{recipe.startUrl}</p>
                          <div className="flex items-center gap-2 mt-1">
                            <Badge variant={(recipe.status || "active") === "active" ? "default" : "secondary"} className="text-xs">
                              {recipe.recordedActions.length > 0 ? `${recipe.recordedActions.length} steps` : "Bookmark"}
                            </Badge>
                            {recipe.lastUsedAt && (
                              <span className="text-xs text-muted-foreground">
                                Last: {format(recipe.lastUsedAt.toDate(), "MMM d")}
                              </span>
                            )}
                            {(recipe.useCount || 0) > 0 && (
                              <span className="text-xs text-muted-foreground">
                                ({recipe.useCount}x used)
                              </span>
                            )}
                          </div>
                        </div>
                        <Button
                          variant="outline"
                          size="sm"
                          onClick={() => {
                            window.open(recipe.startUrl, "_blank", "noopener,noreferrer");
                          }}
                        >
                          <ExternalLink className="h-3.5 w-3.5 mr-1" />
                          Open
                        </Button>
                      </div>
                    ))}
                    <div className="pt-2 border-t">
                      <Button variant="outline" size="sm" asChild className="w-full">
                        <a href={`/partners?id=${partner.id}`}>
                          Configure More Sources
                        </a>
                      </Button>
                    </div>
                  </div>
                )}
              </ScrollArea>
            </TabsContent>
          </Tabs>
        </div>

        {/* Right panel: Preview + Actions */}
        <div className="flex-1 flex flex-col min-h-0 min-w-0">
          {/* Files preview */}
          {activeTab === "files" && (
            selectedFile ? (
              <>
                <div className="flex-1 overflow-hidden">
                  <FilePreview downloadUrl={selectedFile.downloadUrl} fileType={selectedFile.fileType} fileName={selectedFile.fileName} fullSize />
                </div>
                <div className="border-t p-4 flex justify-end gap-2 shrink-0">
                  <Button variant="outline" onClick={onClose}>Cancel</Button>
                  <Button onClick={handleSelectLocalFile} disabled={isConnecting}>
                    {isConnecting ? <Loader2 className="h-4 w-4 mr-2 animate-spin" /> : null}
                    Connect File
                  </Button>
                </div>
              </>
            ) : (
              <div className="flex-1 flex items-center justify-center text-muted-foreground">
                <div className="text-center">
                  <FileText className="h-12 w-12 mx-auto mb-2 opacity-50" />
                  <p>Select a file to preview</p>
                </div>
              </div>
            )
          )}

          {/* Gmail attachments preview */}
          {activeTab === "gmail-attachments" && (
            selectedAttachment ? (
              <>
                <div className="flex-1 overflow-hidden">
                  <GmailAttachmentPreview
                    integrationId={selectedAttachment.integrationId}
                    messageId={selectedAttachment.attachment.messageId}
                    attachmentId={selectedAttachment.attachment.attachmentId}
                    mimeType={selectedAttachment.attachment.mimeType}
                    filename={selectedAttachment.attachment.filename}
                    fullSize
                  />
                </div>
                <div className="border-t p-4 flex justify-end gap-2 shrink-0">
                  <Button variant="outline" onClick={onClose}>Cancel</Button>
                  <Button onClick={handleSaveAttachment} disabled={isSavingAttachment}>
                    {isSavingAttachment ? <Loader2 className="h-4 w-4 mr-2 animate-spin" /> : null}
                    Save & Connect
                  </Button>
                </div>
              </>
            ) : (
              <div className="flex-1 flex items-center justify-center text-muted-foreground">
                <div className="text-center">
                  <Paperclip className="h-12 w-12 mx-auto mb-2 opacity-50" />
                  <p>Select an attachment to preview</p>
                </div>
              </div>
            )
          )}

          {/* Email to PDF preview */}
          {activeTab === "email-to-pdf" && (
            selectedEmail ? (
              <>
                <div className="flex-1 overflow-hidden">
                  {selectedEmail.loadingContent ? (
                    <div className="h-full flex items-center justify-center">
                      <Loader2 className="h-6 w-6 animate-spin text-muted-foreground" />
                    </div>
                  ) : selectedEmail.htmlBody ? (
                    <iframe
                      srcDoc={`<style>html, body { margin: 0; padding: 8px; overflow-x: hidden; width: 100%; }</style>${selectedEmail.htmlBody}`}
                      className="w-full h-full border-0 bg-white"
                      sandbox="allow-same-origin"
                      title="Email content"
                    />
                  ) : selectedEmail.textBody ? (
                    <div className="p-4 overflow-auto h-full">
                      <pre className="whitespace-pre-wrap text-sm font-sans">{selectedEmail.textBody}</pre>
                    </div>
                  ) : (
                    <div className="h-full flex items-center justify-center text-muted-foreground">
                      <p>No content available</p>
                    </div>
                  )}
                </div>
                <div className="border-t p-4 shrink-0">
                  <div className="flex justify-end">
                    <DropdownMenu>
                      <DropdownMenuTrigger asChild>
                        <Button disabled={isConverting}>
                          {isConverting ? (
                            <Loader2 className="h-4 w-4 mr-2 animate-spin" />
                          ) : (
                            <ChevronDown className="h-4 w-4 mr-2" />
                          )}
                          Action
                        </Button>
                      </DropdownMenuTrigger>
                      <DropdownMenuContent align="end" className="w-56">
                        <DropdownMenuLabel>Save as Invoice</DropdownMenuLabel>
                        <DropdownMenuSeparator />
                        <DropdownMenuItem onClick={handleConvertToPdf}>
                          <Mail className="h-4 w-4 mr-2" />
                          Email is Invoice
                        </DropdownMenuItem>
                        {selectedEmail.attachments && selectedEmail.attachments.length > 0 && (
                          <>
                            <DropdownMenuSeparator />
                            <DropdownMenuLabel>Attachments</DropdownMenuLabel>
                            {selectedEmail.attachments
                              .filter((att) => isPdfAttachment(att.mimeType, att.filename))
                              .map((att, idx) => (
                                <DropdownMenuItem
                                  key={att.attachmentId}
                                  onClick={() => handleSaveEmailAttachment(att)}
                                >
                                  <Paperclip className="h-4 w-4 mr-2" />
                                  {att.filename.length > 30
                                    ? `${att.filename.slice(0, 27)}...`
                                    : att.filename}
                                </DropdownMenuItem>
                              ))}
                          </>
                        )}
                      </DropdownMenuContent>
                    </DropdownMenu>
                  </div>
                </div>
              </>
            ) : (
              <div className="flex-1 flex items-center justify-center text-muted-foreground">
                <div className="text-center">
                  <Mail className="h-12 w-12 mx-auto mb-2 opacity-50" />
                  <p>Select an email to preview</p>
                </div>
              </div>
            )
          )}

          {/* Browser tab info panel */}
          {activeTab === "browser" && (
            <div className="flex-1 flex items-center justify-center text-muted-foreground p-8">
              <div className="text-center max-w-md">
                <Globe className="h-12 w-12 mx-auto mb-4 opacity-50" />
                <h3 className="text-lg font-medium text-foreground mb-2">Browser Invoice Collection</h3>
                <p className="text-sm mb-4">
                  The browser extension can automatically collect invoices from partner websites.
                  Select an invoice source from the list to open it in a new tab, then use the extension to download invoices.
                </p>
                <div className="space-y-2 text-xs text-left bg-muted/50 rounded-lg p-4">
                  <p className="font-medium text-foreground">How it works:</p>
                  <ol className="list-decimal list-inside space-y-1">
                    <li>Click &ldquo;Open&rdquo; on an invoice source</li>
                    <li>Log in to the partner website if needed</li>
                    <li>The extension will detect available invoices</li>
                    <li>Select invoices to download and connect</li>
                  </ol>
                </div>
                <Button variant="outline" size="sm" className="mt-4" asChild>
                  <a href="/integrations/browser" target="_blank" rel="noopener noreferrer">
                    <ExternalLink className="h-3.5 w-3.5 mr-1.5" />
                    Extension Settings
                  </a>
                </Button>
              </div>
            </div>
          )}

          {/* Upload and connect (#246): an action, not a fifth tab */}
          <div className="border-t px-4 py-2 flex flex-wrap items-center gap-2 shrink-0 bg-muted/30">
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={openFilePicker}
              disabled={!transaction?.id || isUploadingDrop}
            >
              {isUploadingDrop ? (
                <Loader2 className="h-4 w-4 mr-2 animate-spin" />
              ) : (
                <Upload className="h-4 w-4 mr-2" />
              )}
              Upload and connect
            </Button>
            {!dropOutcomes && !isUploadingDrop && (
              <span className="text-xs text-muted-foreground">or drop Files anywhere here</span>
            )}
            {dropOutcomes && (
              <div className="flex-1 min-w-0 space-y-0.5">
                {dropOutcomes.map((outcome, idx) => (
                  <p
                    key={`${outcome.name}-${idx}`}
                    className={cn(
                      "text-xs truncate flex items-center gap-1",
                      outcome.status === "failed" ? "text-red-600" : "text-muted-foreground"
                    )}
                  >
                    {outcome.status === "failed" ? (
                      <AlertCircle className="h-3 w-3 shrink-0" />
                    ) : (
                      <CheckCircle2 className="h-3 w-3 shrink-0 text-green-600" />
                    )}
                    <span className="truncate">
                      {outcome.name}
                      {outcome.status === "connected" &&
                        (outcome.reusedExisting ? ": already in Files, connected" : ": connected, being read")}
                      {outcome.status === "already-connected" && ": already on this Transaction"}
                      {outcome.status === "failed" && `: ${outcome.error}`}
                    </span>
                  </p>
                ))}
              </div>
            )}
            {connectedByDrop > 0 && (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                onClick={handleUndoDrop}
                disabled={isUndoingDrop}
              >
                {isUndoingDrop ? (
                  <Loader2 className="h-4 w-4 mr-1 animate-spin" />
                ) : (
                  <Undo2 className="h-4 w-4 mr-1" />
                )}
                Undo
              </Button>
            )}
          </div>
        </div>
      </div>
    </ContentOverlay>
    </TooltipProvider>
  );
}

/**
 * The mail tabs' empty state (#245). Says what is actually missing: no
 * mailbox connected at all, versus mailboxes that need re-authentication.
 */
/** The Files tab's sort and chips as last left, apart from the Files-side window's. */
function rememberedFileControls(): ConnectControls {
  return rememberedConnectControls("files");
}

/** Message keys for the sort options; the option values are the helper's. */
const SORT_LABEL_KEYS: Record<ConnectSortMode, string> = {
  best: "sort.best",
  "closest-date": "sort.closestDate",
  newest: "sort.newest",
};

function dateWindowLabelKey(days: ConnectControls["dateWindowDays"]): string {
  if (days === 7) return "dateWindow.days7";
  if (days === 30) return "dateWindow.days30";
  return "dateWindow.all";
}

/** Why the Files tab is empty: the search, the chips, or no Files at all. */
function emptyFilesKey(query: string, controls: ConnectControls): string {
  if (query) return "files.noneForSearch";
  if (controls.partnerOnly || controls.dateWindowDays != null) return "files.noneForFilters";
  return "files.none";
}

function MailTabEmptyState({
  state,
  mailboxes,
  icon,
  purpose,
}: {
  state: "none" | "reauth";
  mailboxes: Array<{ id: string; provider: string; email?: string | null; displayName?: string | null }>;
  icon: ReactNode;
  purpose: string;
}) {
  if (state === "reauth") {
    return (
      <div className="p-6 space-y-3">
        {mailboxes.map((mailbox) => (
          <IntegrationStatusBanner
            key={mailbox.id}
            integration={{
              id: mailbox.provider === "gmail" ? "gmail" : "imap",
              displayName: mailboxLabel(mailbox),
              isConnected: true,
              needsReauth: true,
              integrationId: mailbox.id,
            }}
          />
        ))}
        <div className="text-center text-muted-foreground">
          {icon}
          <p className="text-sm">Reconnect a mailbox to {purpose}</p>
        </div>
      </div>
    );
  }

  return (
    <div className="p-6 space-y-4">
      <IntegrationStatusBanner
        integration={{
          id: "imap",
          displayName: "Mail",
          isConnected: false,
          needsReauth: false,
        }}
      />
      <div className="text-center text-muted-foreground">
        {icon}
        <p className="text-sm">Connect a mailbox to {purpose}</p>
      </div>
    </div>
  );
}
