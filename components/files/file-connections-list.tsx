"use client";

import { useState, useEffect, useRef, type ReactNode } from "react";
import { useTranslations } from "next-intl";
import { format } from "date-fns";
import { X, Loader2, Check, AlertTriangle, Search, Sparkles, Info } from "lucide-react";
import { Button } from "@/components/ui/button";
import { TaxFile, TransactionSuggestion } from "@/types/file";
import { Transaction } from "@/types/transaction";
import { Badge } from "@/components/ui/badge";
import { ConnectButton } from "@/components/ui/connect-button";
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { cn, toDateSafe } from "@/lib/utils";
import { collection, query, where, onSnapshot } from "firebase/firestore";
import { db } from "@/lib/firebase/config";
import { useEcbConverter } from "@/lib/currency";
// What the Outstanding line shows, from the matcher's own derivation (#615).
import { outstandingLineState } from "@/lib/matching/outstanding-line";
import { useFiles } from "@/hooks/use-files";
import { useConnectionConfirmations, useConfirmConnection, type ConnectionConfirmation } from "@/hooks/use-connection-confirmations";
import { ConfirmMark } from "@/components/ui/confirm-mark";
import Link from "next/link";
import {
  getTransactionMatchConfidenceColor,
  getTransactionMatchSourceLabel,
} from "@/lib/matching/transaction-matcher";

// Consistent field row component (matches transaction-files-section and file-detail-panel)
// Uses container queries to stack vertically when panel is narrow (<300px)
function FieldRow({
  label,
  children,
  className,
}: {
  label: string;
  children: React.ReactNode;
  className?: string;
}) {
  return (
    <div
      className={cn(
        "flex items-baseline gap-4 field-row-responsive",
        className
      )}
    >
      <span className="text-sm text-muted-foreground shrink-0 w-28 field-row-label">
        {label}
      </span>
      <span className="text-sm field-row-value">{children}</span>
    </div>
  );
}

function formatAmount(amount: number, currency: string = "EUR") {
  return new Intl.NumberFormat("de-DE", {
    style: "currency",
    currency: currency || "EUR",
  }).format(amount / 100);
}

// Suggestion row for transaction suggestions (similar to transaction-files-section)
interface SuggestionRowProps {
  suggestion: TransactionSuggestion;
  onAccept: () => void;
  onDismiss: () => void;
  disabled?: boolean;
}

function SuggestionRow({
  suggestion,
  onAccept,
  onDismiss,
  disabled,
}: SuggestionRowProps) {
  const { preview, confidence, matchSources, platform } = suggestion;
  const txDate = toDateSafe(preview.date) || (preview.date as unknown as { seconds: number })?.seconds
    ? new Date((preview.date as unknown as { seconds: number }).seconds * 1000)
    : null;

  return (
    <div className="flex items-center gap-2 p-2 -mx-2 rounded bg-amber-50/50 dark:bg-amber-950/20 border border-amber-200/50 dark:border-amber-800/30">
      <div className="min-w-0 flex-1">
        <div className="flex items-center gap-2">
          <p className="text-sm truncate flex-1">{preview.name}</p>
          <Tooltip>
            <TooltipTrigger asChild>
              <Badge
                variant="outline"
                className={cn(
                  "shrink-0 text-xs px-1.5 py-0 cursor-help",
                  getTransactionMatchConfidenceColor(confidence)
                )}
              >
                {confidence}%
              </Badge>
            </TooltipTrigger>
            <TooltipContent side="top" className="max-w-[220px] text-xs">
              <div className="font-medium mb-1">Match signals</div>
              {matchSources.length > 0 ? (
                <div className="space-y-0.5">
                  {matchSources.map((source, idx) => (
                    <div key={idx}>{getTransactionMatchSourceLabel(source, platform)}</div>
                  ))}
                </div>
              ) : (
                <div className="text-muted-foreground">No specific signals</div>
              )}
            </TooltipContent>
          </Tooltip>
        </div>
        <div className="flex items-center justify-between mt-1">
          <p className="text-xs text-muted-foreground">
            {txDate ? format(txDate, "MMM d, yyyy") : ""}
          </p>
          <span className={cn(
            "text-sm font-medium tabular-nums",
            preview.amount < 0 ? "text-amount-negative" : "text-amount-positive"
          )}>
            {/* Show transaction in its native currency - no conversion */}
            {formatAmount(preview.amount, preview.currency)}
          </span>
        </div>
      </div>
      <div className="flex items-center gap-1 shrink-0">
        <button
          type="button"
          onClick={onDismiss}
          disabled={disabled}
          className="p-1 rounded hover:bg-destructive/10 transition-colors"
          title="Dismiss suggestion"
        >
          <X className="h-4 w-4 text-muted-foreground hover:text-destructive" />
        </button>
        <button
          type="button"
          onClick={onAccept}
          disabled={disabled}
          className="p-1 rounded hover:bg-green-100 dark:hover:bg-green-900/30 transition-colors"
          title="Connect transaction"
        >
          <Check className="h-4 w-4 text-muted-foreground hover:text-green-600" />
        </button>
      </div>
    </div>
  );
}

interface TransactionRowProps {
  transaction: Transaction;
  fileCurrency: string;
  onRemove?: () => void;
  disabled?: boolean;
  /** Whether the User made or confirmed this Connection; absent while unknown. */
  confirmation?: ConnectionConfirmation;
  onConfirm?: () => void;
  confirming?: boolean;
}

function TransactionRow({ transaction, fileCurrency, onRemove, disabled, confirmation, onConfirm, confirming }: TransactionRowProps) {
  const convert = useEcbConverter();
  const tConfirm = useTranslations("common.confirmMatch");
  const txDate = toDateSafe(transaction.date);
  const hasCurrencyMismatch = transaction.currency !== fileCurrency;

  // Convert to file currency using transaction/payment date
  let convertedAmount: number | null = null;
  if (hasCurrencyMismatch && txDate) {
    const conversion = convert(
      Math.abs(transaction.amount),
      transaction.currency,
      fileCurrency,
      txDate
    );
    if (conversion) {
      convertedAmount = conversion.amount;
    }
  }

  return (
    <Link
      href={`/transactions?id=${transaction.id}`}
      className="flex items-center justify-between gap-2 p-2 -mx-2 rounded hover:bg-muted/50 transition-colors group overflow-hidden"
    >
      <div className="min-w-0 flex-1 overflow-hidden w-0">
        <p className="text-sm truncate">{transaction.name}</p>
        <p className="text-xs text-muted-foreground">
          {txDate ? format(txDate, "MMM d, yyyy") : ""}
        </p>
      </div>
      <div className="flex items-center gap-2 shrink-0">
        <span className={cn(
          "text-sm font-medium tabular-nums",
          transaction.amount < 0 ? "text-amount-negative" : "text-amount-positive"
        )}>
          {hasCurrencyMismatch && convertedAmount != null ? (
            <>
              ~{formatAmount(transaction.amount < 0 ? -convertedAmount : convertedAmount, fileCurrency)}
              <span className="text-muted-foreground text-xs ml-1">
                ({formatAmount(transaction.amount, transaction.currency)})
              </span>
            </>
          ) : (
            formatAmount(transaction.amount, transaction.currency)
          )}
        </span>
        {confirmation || confirming ? (
          <ConfirmMark
            confirmed={confirmation === "confirmed"}
            onConfirm={onConfirm}
            pending={confirming}
            disabled={disabled}
            revealOnHover
            confirmedLabel={tConfirm("connectionConfirmed")}
            confirmLabel={tConfirm("connectionConfirm")}
          />
        ) : null}
        {onRemove && (
          <button
            type="button"
            onClick={(e) => {
              e.preventDefault();
              e.stopPropagation();
              onRemove();
            }}
            disabled={disabled}
            className="p-1 rounded hover:bg-destructive/10 opacity-0 group-hover:opacity-100 transition-opacity"
          >
            <X className="h-4 w-4 text-muted-foreground hover:text-destructive" />
          </button>
        )}
      </div>
    </Link>
  );
}

interface OutstandingLineProps {
  file: TaxFile;
  transactions: Transaction[];
  /** The User's Files, from the shared list: what else sits on each Transaction. */
  allFiles: TaxFile[];
}

/**
 * The File's Outstanding amount (#615, ADR-0013): what its connected
 * Transactions do not yet pay, or what they paid beyond it. The state is
 * `outstandingLineState`'s, worked out by the helper the matcher scores a
 * further payment against. Nothing is shown when a payment is in another
 * currency: no exchange rate is guessed.
 */
function OutstandingLine({ file, transactions, allFiles }: OutstandingLineProps) {
  const t = useTranslations("files.outstanding");
  const state = outstandingLineState(file, transactions, allFiles);
  if (state.kind === "hidden") return null;
  const currency = file.extractedCurrency || "EUR";

  return (
    <div className="flex items-center justify-between p-2 -mx-2 border-t">
      {state.kind === "open" ? (
        <span className="text-sm tabular-nums text-amount-negative">
          {t("figure", {
            outstanding: formatAmount(state.outstanding, currency),
            total: formatAmount(state.total, currency),
          })}
        </span>
      ) : null}
      {state.kind === "overpaid" ? (
        <span className="text-sm tabular-nums text-amber-600">
          {t("overpaid", { amount: formatAmount(state.overpaid, currency) })}
        </span>
      ) : null}
      {state.kind === "paid" ? <span className="text-sm text-muted-foreground">{t("paid")}</span> : null}
      <div className="flex items-center gap-2 shrink-0">
        {state.kind === "paid" ? (
          <Check className="h-3.5 w-3.5 text-amount-positive" />
        ) : (
          <AlertTriangle
            className={cn("h-3.5 w-3.5", state.kind === "overpaid" ? "text-amber-600" : "text-amount-negative")}
          />
        )}
        {/* Spacer to align with TransactionRow's remove button + chevron */}
        <div className="w-[28px]" />
      </div>
    </div>
  );
}

interface FileConnectionsListProps {
  file: TaxFile;
  onDisconnect?: (transactionId: string) => Promise<void>;
  onConnectClick?: () => void;
  /** Whether the connect overlay is currently open */
  isConnectOpen?: boolean;
  /** Transaction suggestions for this file */
  suggestions?: TransactionSuggestion[];
  /** Accept a transaction suggestion */
  onAcceptSuggestion?: (suggestion: TransactionSuggestion) => Promise<void>;
  /** Dismiss a transaction suggestion */
  onDismissSuggestion?: (transactionId: string) => Promise<void>;
  /** Trigger re-matching for transaction suggestions */
  onTriggerRematch?: () => Promise<void>;
  /** Whether re-matching is in progress */
  isRematching?: boolean;
  /** Trigger AI-powered transaction search */
  onAiSearch?: () => void;
  /** Whether AI search is in progress */
  isAiSearching?: boolean;
  /** Shown right after the heading, e.g. the automation summary. */
  headerAction?: ReactNode;
}

export function FileConnectionsList({
  file,
  onDisconnect,
  onConnectClick,
  isConnectOpen = false,
  suggestions = [],
  onAcceptSuggestion,
  onDismissSuggestion,
  onTriggerRematch,
  isRematching = false,
  onAiSearch,
  isAiSearching = false,
  headerAction,
}: FileConnectionsListProps) {
  const [transactions, setTransactions] = useState<Transaction[]>([]);
  const [loading, setLoading] = useState(true);
  const [disconnecting, setDisconnecting] = useState<string | null>(null);
  const [processingId, setProcessingId] = useState<string | null>(null);
  // The shared list every Files screen already holds: what else sits on each
  // connected Transaction, for the Outstanding line (#615).
  const { files: allFiles } = useFiles();
  const confirmations = useConnectionConfirmations("fileId", file.id);
  const { confirm, pendingPair } = useConfirmConnection();

  // Track previous file ID to detect actual file changes vs. data updates
  const prevFileIdRef = useRef<string | null>(null);

  // Fetch connected transactions
  useEffect(() => {
    const isFileChange = prevFileIdRef.current !== file.id;
    prevFileIdRef.current = file.id;

    if (file.transactionIds.length === 0) {
      // eslint-disable-next-line react-hooks/set-state-in-effect -- loads on mount and when its inputs change; the loader sets its own loading and result state
      setTransactions([]);
      setLoading(false);
      return;
    }

    // Only show loading on initial load or when switching files
    // Don't show loading for realtime updates (prevents flicker during processing)
    if (isFileChange) {
      setLoading(true);
    }

    const q = query(
      collection(db, "transactions"),
      where("fileIds", "array-contains", file.id)
    );

    const unsubscribe = onSnapshot(
      q,
      (snapshot) => {
        const data = snapshot.docs.map((doc) => ({
          id: doc.id,
          ...doc.data(),
        })) as Transaction[];
        setTransactions(data);
        setLoading(false);
      },
      (error) => {
        console.error("Error fetching connected transactions:", error);
        setLoading(false);
      }
    );

    return () => unsubscribe();
  }, [file.id, file.transactionIds.length]);

  const handleDisconnect = async (transactionId: string) => {
    if (!onDisconnect) return;
    setDisconnecting(transactionId);
    try {
      await onDisconnect(transactionId);
    } catch (error) {
      console.error("Failed to disconnect transaction:", error);
    } finally {
      setDisconnecting(null);
    }
  };

  const handleAcceptSuggestion = async (suggestion: TransactionSuggestion) => {
    if (!onAcceptSuggestion) return;
    setProcessingId(suggestion.transactionId);
    try {
      await onAcceptSuggestion(suggestion);
    } finally {
      setProcessingId(null);
    }
  };

  const handleDismissSuggestion = async (transactionId: string) => {
    if (!onDismissSuggestion) return;
    setProcessingId(transactionId);
    try {
      await onDismissSuggestion(transactionId);
    } finally {
      setProcessingId(null);
    }
  };

  const currency = file.extractedCurrency || transactions[0]?.currency || "EUR";

  // Filter out suggestions for already connected transactions
  const filteredSuggestions = suggestions.filter(
    (s) => !file.transactionIds?.includes(s.transactionId)
  );
  const hasSuggestions = filteredSuggestions.length > 0;

  const hasTransactions = transactions.length > 0;

  return (
    <TooltipProvider>
      <div className="space-y-2">
        {/* Header with title and action buttons */}
        <div className="@container flex items-start justify-between gap-2 @sm:items-center">
          <div className="flex flex-1 flex-col items-start gap-1 @sm:flex-row @sm:items-center @sm:gap-2">
            <h3 className="text-sm font-semibold">Transaction</h3>
            {headerAction ? <div className="@sm:ml-auto">{headerAction}</div> : null}
          </div>
          <div className="flex items-center gap-1 empty:hidden">
            {/* Search button to trigger AI transaction search */}
            {onAiSearch && !hasTransactions && (
              <Tooltip>
                <TooltipTrigger asChild>
                  <Button
                    variant="ghost"
                    size="icon"
                    className="h-6 w-6"
                    onClick={onAiSearch}
                    disabled={isAiSearching}
                  >
                    {isAiSearching ? (
                      <Loader2 className="h-3.5 w-3.5 animate-spin" />
                    ) : (
                      <Search className="h-3.5 w-3.5" />
                    )}
                  </Button>
                </TooltipTrigger>
                <TooltipContent>Search for matching transactions</TooltipContent>
              </Tooltip>
            )}
          </div>
        </div>

        {loading ? (
          <div className="flex items-center gap-2 py-2">
            <Loader2 className="h-4 w-4 animate-spin text-muted-foreground" />
            <span className="text-sm text-muted-foreground">Loading...</span>
          </div>
        ) : hasTransactions ? (
          <div className="space-y-0.5">
            {transactions.map((tx) => (
              <TransactionRow
                key={tx.id}
                transaction={tx}
                fileCurrency={currency}
                onRemove={onDisconnect ? () => handleDisconnect(tx.id) : undefined}
                disabled={disconnecting === tx.id}
                confirmation={confirmations.get(tx.id)}
                onConfirm={() => confirm(file.id, tx.id)}
                confirming={pendingPair === `${file.id}:${tx.id}`}
              />
            ))}
            {/* Add button after transactions */}
            <div className="pt-1">
              <ConnectButton
                onClick={onConnectClick}
                isOpen={isConnectOpen}
                label="Add"
              />
            </div>
            {/* What the File still has Outstanding (#615); the Remainder is the Transaction's word */}
            {file.extractedAmount != null && (
              <OutstandingLine file={file} transactions={transactions} allFiles={allFiles} />
            )}
          </div>
        ) : (
          <FieldRow label="Connect">
            <ConnectButton
              onClick={onConnectClick}
              isOpen={isConnectOpen}
            />
          </FieldRow>
        )}

        {/* Transaction Suggestions - shown when no transactions connected */}
        {!hasTransactions && hasSuggestions && (
          <div className="space-y-2 pt-2">
            <div className="flex items-center gap-2">
              <Sparkles className="h-3.5 w-3.5 text-amber-500" />
              <span className="text-sm text-muted-foreground">Suggested transactions</span>
              <Badge variant="secondary" className="text-xs">
                {filteredSuggestions.length}
              </Badge>
            </div>
            <div className="space-y-1">
              {filteredSuggestions.map((suggestion) => (
                <SuggestionRow
                  key={suggestion.transactionId}
                  suggestion={suggestion}
                  onAccept={() => handleAcceptSuggestion(suggestion)}
                  onDismiss={() => handleDismissSuggestion(suggestion.transactionId)}
                  disabled={processingId === suggestion.transactionId}
                />
              ))}
            </div>
          </div>
        )}
      </div>
    </TooltipProvider>
  );
}
