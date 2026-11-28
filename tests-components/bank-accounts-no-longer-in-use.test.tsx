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

const server = vi.hoisted(() => ({
  noLongerInUse: [] as string[],
  calls: [] as string[],
  /** The read fails. */
  fails: false,
  /** When set, the read waits for it. */
  gate: null as Promise<void> | null,
}));
const held = vi.hoisted(() => ({ sources: [] as unknown[], loading: false }));

vi.mock("@/lib/firebase/callable", () => ({
  callFunction: vi.fn(async (name: string) => {
    server.calls.push(name);
    if (server.gate) await server.gate;
    if (server.fails) throw new Error("unavailable");
    return { sourceIds: server.noLongerInUse };
  }),
}));
vi.mock("@/components/auth", () => ({ useAuth: () => ({ userId: "u-1" }) }));
vi.mock("@/hooks/use-sources", () => ({
  useSources: () => ({ sources: held.sources, loading: held.loading, addSource: async () => "s-new" }),
}));
vi.mock("next/navigation", () => ({ useRouter: () => ({ push: () => {} }) }));
vi.mock("@/hooks/use-page-title", () => ({ usePageTitle: () => {} }));
vi.mock("@/components/sources/add-source-dialog", () => ({ AddSourceDialog: () => null }));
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
import SourcesPage from "@/app/(dashboard)/sources/page";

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
  server.fails = false;
  server.gate = null;
  held.sources = [];
  held.loading = false;
});

function renderPage() {
  return render(
    <NextIntlClientProvider locale="en" messages={en}>
      <SourcesPage />
    </NextIntlClientProvider>
  );
}

describe("the Bank Accounts page", () => {
  it("shows no account until the groups are known, then each in its group, after one read", async () => {
    let answer = () => {};
    server.gate = new Promise<void>((resolve) => {
      answer = resolve;
    });
    server.noLongerInUse = ["s-old"];
    // The accounts still load: nothing is asked yet.
    held.loading = true;
    const page = renderPage();
    expect(server.calls).toEqual([]);

    held.sources = [OLD, CURRENT];
    held.loading = false;
    page.rerender(
      <NextIntlClientProvider locale="en" messages={en}>
        <SourcesPage />
      </NextIntlClientProvider>
    );

    // Asked, not answered: no card is on screen as "in use" to be moved later.
    await waitFor(() => expect(server.calls).toEqual(["getBankAccountsNoLongerInUse"]));
    expect(screen.queryByText("SevDesk 2019")).toBeNull();
    expect(screen.queryByText("Erste Business")).toBeNull();

    answer();

    await waitFor(() => expect(screen.getByText("Erste Business")).toBeTruthy());
    expect(screen.getByRole("button", { name: /No longer in use/ })).toBeTruthy();
    expect(screen.queryByText("SevDesk 2019")).toBeNull();
    expect(server.calls).toEqual(["getBankAccountsNoLongerInUse"]);
  });

  it("a failed read leaves every account in use, and the list renders", async () => {
    server.fails = true;
    held.sources = [OLD, CURRENT];
    renderPage();

    await waitFor(() => expect(screen.getByText("SevDesk 2019")).toBeTruthy());
    expect(screen.getByText("Erste Business")).toBeTruthy();
    expect(screen.queryByRole("button", { name: /No longer in use/ })).toBeNull();
    expect(server.calls).toEqual(["getBankAccountsNoLongerInUse"]);
  });

  it("with no Bank Account it asks nothing and shows the empty state", () => {
    renderPage();

    expect(screen.getByText("No bank accounts yet")).toBeTruthy();
    expect(server.calls).toEqual([]);
  });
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
