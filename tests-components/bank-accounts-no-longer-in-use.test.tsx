/**
 * Bank Accounts no longer in use (#817), as the User sees them: in the Bank
 * Account list they sit in their own group at the bottom, greyed out and
 * collapsed, and still open; where a Cash Box is picked they are offered
 * after the ones in use. Which accounts those are is the server's answer
 * (`getBankAccountsNoLongerInUse`), stubbed here.
 */

import * as React from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { NextIntlClientProvider } from "next-intl";
import en from "@/messages/en.json";
import type { TransactionSource } from "@/types/source";
import type { TaxFile } from "@/types/file";

const server = vi.hoisted(() => ({ noLongerInUse: [] as string[], calls: [] as string[] }));
const held = vi.hoisted(() => ({ sources: [] as unknown[] }));

vi.mock("@/lib/firebase/callable", () => ({
  callFunction: vi.fn(async (name: string) => {
    server.calls.push(name);
    return { sourceIds: server.noLongerInUse };
  }),
}));
vi.mock("@/components/auth", () => ({ useAuth: () => ({ userId: "u-1" }) }));
vi.mock("@/hooks/use-sources", () => ({ useSources: () => ({ sources: held.sources }) }));
// The dialog's own behaviour is covered elsewhere; here only the order it is handed.
vi.mock("@/components/sources/add-cash-payment-dialog", () => ({
  AddCashPaymentDialog: ({ cashBoxes }: { cashBoxes: Array<{ id: string; name: string }> }) => (
    <ol aria-label="cash boxes">
      {cashBoxes.map((box) => (
        <li key={box.id}>{box.name}</li>
      ))}
    </ol>
  ),
}));

import { SourceList } from "@/components/sources/source-list";
import { useFileCashPayment } from "@/components/files/file-cash-payment-action";

function account(id: string, name: string, extra: Partial<TransactionSource> = {}): TransactionSource {
  return { id, name, accountKind: "bank_account", type: "csv", currency: "EUR", isActive: true, userId: "u-1", ...extra } as TransactionSource;
}

const CURRENT = account("s-current", "Erste Business");
const OLD = account("s-old", "SevDesk 2019");

function renderList(noLongerInUseIds: ReadonlySet<string>, onSourceClick = vi.fn(), onImportClick = vi.fn()) {
  render(
    <NextIntlClientProvider locale="en" messages={en}>
      <SourceList
        sources={[OLD, CURRENT]}
        noLongerInUseIds={noLongerInUseIds}
        loading={false}
        onSourceClick={onSourceClick}
        onImportClick={onImportClick}
      />
    </NextIntlClientProvider>
  );
  return { onSourceClick, onImportClick };
}

beforeEach(() => {
  server.noLongerInUse = [];
  server.calls.length = 0;
  held.sources = [];
});

describe("the Bank Account list", () => {
  it("shows no group while every account is in use", () => {
    renderList(new Set());

    expect(screen.getByText("Erste Business")).toBeTruthy();
    expect(screen.getByText("SevDesk 2019")).toBeTruthy();
    expect(screen.queryByRole("button", { name: /No longer in use/ })).toBeNull();
  });

  it("keeps an account no longer in use in its own group, collapsed by default", () => {
    renderList(new Set(["s-old"]));

    expect(screen.getByText("Erste Business")).toBeTruthy();
    const group = screen.getByRole("button", { name: /No longer in use/ });
    expect(group.getAttribute("aria-expanded")).toBe("false");
    expect(group.textContent).toContain("1");
    expect(screen.queryByText("SevDesk 2019")).toBeNull();
  });

  it("opens the group below the accounts in use, with its accounts greyed out", () => {
    renderList(new Set(["s-old"]));

    fireEvent.click(screen.getByRole("button", { name: /No longer in use/ }));

    const old = screen.getByText("SevDesk 2019");
    const current = screen.getByText("Erste Business");
    expect(old.closest("[data-muted='true']")).not.toBeNull();
    expect(current.closest("[data-muted='true']")).toBeNull();
    // The account in use comes first in the document, the group after it.
    expect(current.compareDocumentPosition(old) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it("a greyed-out account still opens and still imports", () => {
    const { onSourceClick, onImportClick } = renderList(new Set(["s-old"]));
    fireEvent.click(screen.getByRole("button", { name: /No longer in use/ }));

    fireEvent.click(screen.getByText("SevDesk 2019"));
    expect(onSourceClick).toHaveBeenCalledWith(OLD);

    const card = screen.getByText("SevDesk 2019").closest("[data-muted='true']") as HTMLElement;
    fireEvent.click(card.querySelector("[data-onboarding='import-transactions']") as HTMLElement);
    expect(onImportClick).toHaveBeenCalledWith(OLD);
  });
});

function CashPaymentFromFile() {
  const cashPayment = useFileCashPayment({ id: "f-1", fileName: "bon.pdf" } as TaxFile);
  return (
    <div>
      <button onClick={cashPayment.open}>open</button>
      {cashPayment.dialog}
    </div>
  );
}

describe("the Cash Box picker", () => {
  it("offers the Cash Box no longer in use after the ones in use, and still offers it", async () => {
    held.sources = [
      account("s-kassa-2019", "Kassa 2019", { accountKind: "cash" }),
      account("s-bank", "Erste Business"),
      account("s-kassa", "Kassa", { accountKind: "cash" }),
    ];
    server.noLongerInUse = ["s-kassa-2019"];
    render(<CashPaymentFromFile />);
    // Nothing is read for a File whose dialog was never opened.
    expect(server.calls).toEqual([]);

    fireEvent.click(screen.getByText("open"));

    await waitFor(() => expect(server.calls).toEqual(["getBankAccountsNoLongerInUse"]));
    await waitFor(() =>
      expect(Array.from(screen.getByLabelText("cash boxes").children).map((li) => li.textContent)).toEqual([
        "Kassa",
        "Kassa 2019",
      ])
    );
  });
});
