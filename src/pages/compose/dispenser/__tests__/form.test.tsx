import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { DispenserForm } from "../form";

let mockAssetData: {
  availableBalance: string;
  spendableBalance: string;
  assetInfo: { asset: string; divisible: boolean; locked: boolean; supply: string; issuer: string; description: string; asset_longname: null };
} = {
  availableBalance: "10",
  spendableBalance: "10",
  assetInfo: { asset: "RAREPEPE", divisible: false, locked: true, supply: "300", issuer: "", description: "", asset_longname: null },
};

vi.mock("@/contexts/composer-context-object", () => ({
  useComposer: () => ({
    state: { error: null, isComposing: false },
    clearError: vi.fn(),
    activeAddress: { address: "1CounterpartyXXXXXXXXXXXXXXXUWLpVr", name: "Address 1" },
    activeWallet: { name: "Test Wallet" },
    settings: {},
    showHelpText: false,
    feeRate: 1,
    setFeeRate: vi.fn(),
  }),
}));
vi.mock("@/hooks/useAssetDetails", () => ({
  useAssetDetails: () => ({ data: mockAssetData, error: null }),
}));
vi.mock("@/hooks/useTradingPair", () => ({ useTradingPair: () => ({ data: null }) }));
vi.mock("@/components/domain/balance/balance-header", () => ({ BalanceHeader: () => null }));
vi.mock("@/components/domain/address/address-header", () => ({ AddressHeader: () => null }));
vi.mock("@/components/ui/inputs/fee-rate-input", () => ({ FeeRateInput: () => null }));

describe("DispenserForm validation", () => {
  it("renders a visible error when escrow is less than give quantity and clears on edit", async () => {
    const formAction = vi.fn();
    const { container } = render(
      <DispenserForm formAction={formAction} initialFormData={null} asset="RAREPEPE" />
    );

    const escrowInput = container.querySelector<HTMLInputElement>('input[name="escrow_quantity_display"]')!;
    const priceInput = container.querySelector<HTMLInputElement>('input[name="mainchainrate_display"]')!;
    const giveInput = container.querySelector<HTMLInputElement>('input[name="give_quantity_display"]')!;

    fireEvent.change(escrowInput, { target: { value: "2" } });
    fireEvent.change(priceInput, { target: { value: "0.001" } });
    fireEvent.change(giveInput, { target: { value: "5" } });
    fireEvent.submit(container.querySelector("form")!);

    await waitFor(() => {
      expect(screen.getByRole("alert")).toHaveTextContent(/greater than or equal to give quantity/i);
    });
    expect(formAction).not.toHaveBeenCalled();

    // Editing price clears the error
    fireEvent.change(priceInput, { target: { value: "0.002" } });
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("blocks submit with a visible error when escrow exceeds spendable balance", async () => {
    const formAction = vi.fn();
    const { container } = render(
      <DispenserForm formAction={formAction} initialFormData={null} asset="RAREPEPE" />
    );

    const escrowInput = container.querySelector<HTMLInputElement>('input[name="escrow_quantity_display"]')!;
    const priceInput = container.querySelector<HTMLInputElement>('input[name="mainchainrate_display"]')!;
    const giveInput = container.querySelector<HTMLInputElement>('input[name="give_quantity_display"]')!;

    fireEvent.change(escrowInput, { target: { value: "15" } });
    fireEvent.change(priceInput, { target: { value: "0.001" } });
    fireEvent.change(giveInput, { target: { value: "1" } });
    fireEvent.submit(container.querySelector("form")!);

    await waitFor(() => {
      expect(screen.getByRole("alert")).toHaveTextContent(/Insufficient RAREPEPE balance\. Available: 10/i);
    });
    expect(formAction).not.toHaveBeenCalled();
  });

  it("blocks invalid give/escrow/price inputs and submits when valid", async () => {
    const formAction = vi.fn();
    const { container } = render(
      <DispenserForm formAction={formAction} initialFormData={null} asset="RAREPEPE" />
    );

    const escrowInput = container.querySelector<HTMLInputElement>('input[name="escrow_quantity_display"]')!;
    const priceInput = container.querySelector<HTMLInputElement>('input[name="mainchainrate_display"]')!;
    const giveInput = container.querySelector<HTMLInputElement>('input[name="give_quantity_display"]')!;

    // Fractional give_quantity on an indivisible asset is caught by DispenserForm
    fireEvent.change(escrowInput, { target: { value: "5" } });
    fireEvent.change(priceInput, { target: { value: "0.001" } });
    fireEvent.change(giveInput, { target: { value: "1.5" } });
    fireEvent.submit(container.querySelector("form")!);

    await waitFor(() => {
      expect(screen.getByRole("alert")).toHaveTextContent(/valid amount per dispense/i);
    });
    expect(formAction).not.toHaveBeenCalled();

    // Zero escrow is caught too (wait for submit button to settle after editing)
    fireEvent.change(giveInput, { target: { value: "1" } });
    fireEvent.change(escrowInput, { target: { value: "0" } });
    await waitFor(() => expect(screen.getByRole("button", { name: /continue/i })).not.toBeDisabled());
    fireEvent.submit(container.querySelector("form")!);

    await waitFor(() => {
      expect(screen.getByRole("alert")).toHaveTextContent(/valid escrow amount/i);
    });
    expect(formAction).not.toHaveBeenCalled();

    // Valid values submit cleanly
    fireEvent.change(escrowInput, { target: { value: "5" } });
    await waitFor(() => expect(screen.getByRole("button", { name: /continue/i })).not.toBeDisabled());
    fireEvent.submit(container.querySelector("form")!);

    await waitFor(() => {
      expect(formAction).toHaveBeenCalledTimes(1);
    });
  });
});
