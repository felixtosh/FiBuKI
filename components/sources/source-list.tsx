"use client";

import { useState } from "react";
import { useTranslations } from "next-intl";
import { Building2, ChevronDown, Link2, Plus } from "lucide-react";
import { TransactionSource } from "@/types/source";
import { splitByUse } from "@/functions/src/sources/bankAccountUse";
import { Badge } from "@/components/ui/badge";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { cn } from "@/lib/utils";
import { SourceCard } from "./source-card";
import { Skeleton } from "@/components/ui/skeleton";
import { TableEmptyState } from "@/components/ui/table-empty-state";

type IdSet = ReadonlySet<string>;
const NONE: IdSet = new Set();

interface SourceListProps {
  sources: TransactionSource[];
  /** The Bank Accounts no longer in use (#817): their own group at the bottom, collapsed. */
  noLongerInUseIds?: IdSet;
  loading: boolean;
  onSourceClick: (source: TransactionSource) => void;
  onImportClick: (source: TransactionSource) => void;
  onConnectClick?: () => void;
  onAddManualClick?: () => void;
}

export function SourceList({
  sources,
  noLongerInUseIds = NONE,
  loading,
  onSourceClick,
  onImportClick,
  onConnectClick,
  onAddManualClick,
}: SourceListProps) {
  const t = useTranslations("sources.noLongerInUse");
  const [isUnusedOpen, setIsUnusedOpen] = useState(false);
  if (loading) {
    return (
      <div className="grid gap-4 md:grid-cols-2 lg:grid-cols-3">
        {[...Array(3)].map((_, i) => (
          <div key={i} className="p-6 border rounded-lg">
            <Skeleton className="h-5 w-32 mb-2" />
            <Skeleton className="h-4 w-48 mb-4" />
            <Skeleton className="h-4 w-24" />
          </div>
        ))}
      </div>
    );
  }

  if (sources.length === 0) {
    return (
      <TableEmptyState
        icon={<Building2 className="h-full w-full" />}
        title="No bank accounts yet"
        description="Connect a bank account to automatically sync transactions, or add one manually to import CSV files."
        action={{
          label: "Connect Bank",
          onClick: () => onConnectClick?.(),
          icon: <Link2 className="h-4 w-4" />,
          dataAttributes: { onboarding: "connect-bank" },
        }}
        secondaryAction={{
          label: "Add Manual",
          onClick: () => onAddManualClick?.(),
          icon: <Plus className="h-4 w-4" />,
          dataAttributes: { onboarding: "add-account" },
        }}
        size="lg"
      />
    );
  }

  const { active, noLongerInUse } = splitByUse(sources, noLongerInUseIds);
  return (
    <div className="space-y-6">
      {active.length > 0 ? (
        <SourceCards sources={active} onSourceClick={onSourceClick} onImportClick={onImportClick} />
      ) : null}
      {noLongerInUse.length > 0 ? (
        <Collapsible open={isUnusedOpen} onOpenChange={setIsUnusedOpen}>
          <CollapsibleTrigger asChild>
            <button
              type="button"
              className="flex w-full items-center gap-2 rounded-lg px-3 py-2 -mx-3 text-muted-foreground hover:bg-muted/50 transition-colors"
            >
              <ChevronDown className={cn("h-4 w-4 transition-transform duration-200", !isUnusedOpen && "-rotate-90")} />
              <span className="text-sm font-medium">{t("title")}</span>
              <Badge variant="secondary" className="text-xs">
                {noLongerInUse.length}
              </Badge>
            </button>
          </CollapsibleTrigger>
          <CollapsibleContent className="animate-in fade-in slide-in-from-top-2 duration-200 ease-slide">
            <p className="pb-3 pt-1 text-sm text-muted-foreground">{t("hint")}</p>
            <SourceCards sources={noLongerInUse} muted onSourceClick={onSourceClick} onImportClick={onImportClick} />
          </CollapsibleContent>
        </Collapsible>
      ) : null}
    </div>
  );
}

interface SourceCardsProps {
  sources: TransactionSource[];
  /** Greyed out: the Bank Accounts no longer in use. */
  muted?: boolean;
  onSourceClick: (source: TransactionSource) => void;
  onImportClick: (source: TransactionSource) => void;
}

function SourceCards({ sources, muted = false, onSourceClick, onImportClick }: SourceCardsProps) {
  return (
    <div className="grid gap-4 md:grid-cols-2 lg:grid-cols-3">
      {sources.map((source) => (
        <SourceCard
          key={source.id}
          source={source}
          muted={muted}
          onClick={() => onSourceClick(source)}
          onImportClick={() => onImportClick(source)}
        />
      ))}
    </div>
  );
}
