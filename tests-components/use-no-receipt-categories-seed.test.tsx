/**
 * #883: a User missing a No-document Category template is seeded by the server
 * through `seedNoReceiptCategories`. The hook asks once per User and page,
 * shares that one call between every open panel, and while an import runs
 * (or the call fails) asks again with a growing pause, not in a tight loop.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, renderHook } from "@testing-library/react";

const initializeUserCategories = vi.fn();
vi.mock("@/lib/operations", () => ({
  initializeUserCategories: (...args: unknown[]) => initializeUserCategories(...args),
  assignCategoryToTransaction: vi.fn(),
  removeCategoryFromTransaction: vi.fn(),
  assignReceiptLostCategory: vi.fn(),
  retriggerUserCategories: vi.fn(),
  removePartnerFromCategory: vi.fn(),
  triggerCategoryMatchingForAll: vi.fn(),
}));

let userId = "seed-user-1";
vi.mock("@/components/auth", () => ({ useAuth: () => ({ userId }) }));
vi.mock("@/lib/firebase/config", () => ({ db: {} }));

// The User's categories as the listener reports them: none at first, so every
// template is missing; `emit` reports a later change.
type Snapshot = { docs: Array<{ id: string; data: () => Record<string, unknown> }> };
const listeners = new Set<(s: Snapshot) => void>();
const emit = (s: Snapshot) => listeners.forEach((next) => next(s));
vi.mock("firebase/firestore", () => ({
  collection: () => ({}),
  query: () => ({}),
  where: () => ({}),
  orderBy: () => ({}),
  onSnapshot: (_q: unknown, next: (s: Snapshot) => void) => {
    listeners.add(next);
    next({ docs: [] });
    return () => listeners.delete(next);
  },
}));

import { useNoReceiptCategories } from "@/hooks/use-no-receipt-categories";
import { NO_RECEIPT_CATEGORY_TEMPLATES } from "@/lib/data/no-receipt-category-templates";

let n = 0;
beforeEach(() => {
  vi.useFakeTimers();
  initializeUserCategories.mockReset();
  // Each case is a fresh User, so what the hook remembers per User starts empty.
  userId = `seed-user-${++n}`;
});

afterEach(() => {
  vi.useRealTimers();
});

const settle = (ms = 0) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });

describe("seeding the missing No-document Categories", () => {
  it("asks once, and not again after it succeeded, even while the listener still lacks the new category", async () => {
    initializeUserCategories.mockResolvedValue({ created: 1, skipped: 10, importing: false });
    renderHook(() => useNoReceiptCategories());
    await settle(10 * 60_000);
    expect(initializeUserCategories).toHaveBeenCalledTimes(1);
  });

  it("stops loading when the new categories arrive before the seed call answers", async () => {
    let answer: (v: unknown) => void = () => undefined;
    initializeUserCategories.mockReturnValue(new Promise((resolve) => (answer = resolve)));
    const { result } = renderHook(() => useNoReceiptCategories());
    await settle();
    expect(result.current.loading).toBe(true);

    // The change stream delivers every category first, then the call returns.
    await act(async () => {
      emit({
        docs: NO_RECEIPT_CATEGORY_TEMPLATES.map((t) => ({ id: t.id, data: () => ({ templateId: t.id, name: t.name }) })),
      });
    });
    await act(async () => {
      answer({ created: 1, skipped: 10, importing: false });
    });
    await settle();

    expect(result.current.loading).toBe(false);
    expect(initializeUserCategories).toHaveBeenCalledTimes(1);
  });

  it("shares one call between every open panel", async () => {
    initializeUserCategories.mockReturnValue(new Promise(() => undefined));
    renderHook(() => useNoReceiptCategories());
    renderHook(() => useNoReceiptCategories());
    renderHook(() => useNoReceiptCategories());
    await settle(60_000);
    expect(initializeUserCategories).toHaveBeenCalledTimes(1);
  });

  it("while an import runs, asks again with a growing pause, and stops once seeded", async () => {
    initializeUserCategories.mockResolvedValue({ created: 0, skipped: 0, importing: true });
    renderHook(() => useNoReceiptCategories());
    renderHook(() => useNoReceiptCategories());

    await settle();
    expect(initializeUserCategories).toHaveBeenCalledTimes(1);
    await settle(1_000);
    expect(initializeUserCategories).toHaveBeenCalledTimes(1);

    // A minute of an import: a handful of asks, not one per render.
    await settle(60_000);
    const inAMinute = initializeUserCategories.mock.calls.length;
    expect(inAMinute).toBeGreaterThan(1);
    expect(inAMinute).toBeLessThanOrEqual(5);

    initializeUserCategories.mockResolvedValue({ created: 1, skipped: 10, importing: false });
    await settle(30 * 60_000);
    const seededAt = initializeUserCategories.mock.calls.length;
    await settle(30 * 60_000);
    expect(initializeUserCategories).toHaveBeenCalledTimes(seededAt);
  });

  it("a failing call is retried with a pause too", async () => {
    initializeUserCategories.mockRejectedValue(new Error("unavailable"));
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    renderHook(() => useNoReceiptCategories());
    await settle(60_000);
    expect(initializeUserCategories.mock.calls.length).toBeGreaterThan(1);
    expect(initializeUserCategories.mock.calls.length).toBeLessThanOrEqual(5);
    error.mockRestore();
  });
});
