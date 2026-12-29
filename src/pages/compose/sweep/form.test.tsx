import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { SweepOptions } from "@/core/counterparty/compose";
import { SweepForm } from "./form";

let mockActiveAddress = "1CounterpartyXXXXXXXXXXXXXXXUWLpVr";

vi.mock("@/contexts/composer-context-object", () => ({
  useComposer: () => ({
    state: { error: null, isComposing: false }, clearError: vi.fn(),
    activeAddress: { address: mockActiveAddress }, activeWallet: { name: "Test" },
    showHelpText: false, feeRate: 1, setFeeRate: vi.fn(), settings: {},
  }),
}));
vi.mock("@/hooks/useAssetDetails", () => ({ useAssetDetails: () => ({ data: { availableBalance: "0" } }) }));
vi.mock("@/components/domain/address/address-header", () => ({ AddressHeader: () => null }));
vi.mock("@/components/ui/inputs/fee-rate-input", () => ({ FeeRateInput: () => null }));

function restoredFlags(flags: unknown): string | undefined {
  const { container, unmount } = render(
    <SweepForm formAction={vi.fn()} initialFormData={{ destination: "", flags } as unknown as SweepOptions} />
  );
  const value = container.querySelector<HTMLInputElement>('input[name="flags"]')?.value;
  unmount();
  return value;
}

describe("SweepForm", () => {
  // The composer keeps the submitted form as strings, so going back from review restores "2", not 2.
  it.each([
    ["1", "1"],
    ["2", "2"],
    ["3", "3"],
    [2, "2"],
    [6, "2"],
    [undefined, "3"],
  ])("restores the sweep type from flags %j", (flags, expected) => {
    mockActiveAddress = "1CounterpartyXXXXXXXXXXXXXXXUWLpVr";
    expect(restoredFlags(flags)).toBe(expected);
  });

  it("blocks sweeping to the same source address (including case-insensitive Bech32)", () => {
    mockActiveAddress = "bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4";
    const formAction = vi.fn();
    render(<SweepForm formAction={formAction} initialFormData={null} />);

    const input = screen.getByPlaceholderText(/destination address/i);
    fireEvent.change(input, { target: { value: "BC1QW508D6QEJXTDG4Y5R3ZARVARY0C5XW7KV8F3T4" } });

    expect(screen.getByRole("alert")).toHaveTextContent(/cannot be the same as the source address/i);
    const submit = screen.getByRole("button", { name: /^sweep$/i });
    expect(submit).toBeDisabled();
    expect(formAction).not.toHaveBeenCalled();
  });
});
