import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { OrderForm } from "../form";

const mockAssetDetails: Record<string, {
  isDivisible: boolean;
  availableBalance: string;
  spendableBalance: string;
  assetInfo: { asset: string; divisible: boolean; locked: boolean; supply: string; issuer: string; description: string; asset_longname: null };
}> = {
  XCP: {
    isDivisible: true,
    availableBalance: "100",
    spendableBalance: "100",
    assetInfo: { asset: "XCP", divisible: true, locked: true, supply: "2600000", issuer: "", description: "", asset_longname: null },
  },
  PEPECASH: {
    isDivisible: true,
    availableBalance: "500",
    spendableBalance: "500",
    assetInfo: { asset: "PEPECASH", divisible: true, locked: true, supply: "700000000", issuer: "", description: "", asset_longname: null },
  },
  BTC: {
    isDivisible: true,
    availableBalance: "0.5",
    spendableBalance: "0.5",
    assetInfo: { asset: "BTC", divisible: true, locked: true, supply: "21000000", issuer: "", description: "", asset_longname: null },
  },
  RAREPEPE: {
    isDivisible: false,
    availableBalance: "10",
    spendableBalance: "10",
    assetInfo: { asset: "RAREPEPE", divisible: false, locked: true, supply: "300", issuer: "", description: "", asset_longname: null },
  },
};

vi.mock("react-router", () => ({ useNavigate: () => vi.fn() }));
vi.mock("@/contexts/settings-context", () => ({
  useSettings: () => ({ settings: { pinnedAssets: [] } }),
}));
vi.mock("@/contexts/composer-context-object", () => ({
  useComposer: () => ({
    state: { error: null, isComposing: false },
    clearError: vi.fn(),
    activeAddress: { address: "1CounterpartyXXXXXXXXXXXXXXXUWLpVr", name: "Address 1" },
    activeWallet: { name: "Test Wallet" },
    settings: { defaultOrderExpiration: 8064 },
    showHelpText: false,
    feeRate: 1,
    setFeeRate: vi.fn(),
  }),
}));
vi.mock("@/hooks/useAssetDetails", () => ({
  useAssetDetails: (asset: string) => ({ data: mockAssetDetails[asset] }),
}));
vi.mock("@/hooks/usePool", () => ({ usePool: () => ({ data: null }) }));
vi.mock("@/hooks/useTradingPair", () => ({ useTradingPair: () => ({ data: null }) }));
vi.mock("@/components/domain/balance/balance-header", () => ({ BalanceHeader: () => null }));
vi.mock("@/components/domain/address/address-header", () => ({ AddressHeader: () => null }));
vi.mock("@/components/ui/inputs/fee-rate-input", () => ({ FeeRateInput: () => null }));

describe("OrderForm total precision validation", () => {
  it("blocks submit and shows inline error when amount * price exceeds 8 decimal places for a divisible quote", () => {
    const formAction = vi.fn();
    const { container } = render(
      <OrderForm
        formAction={formAction}
        initialFormData={null}
        giveAsset="PEPECASH"
        urlParams={{ type: "sell", quote: "XCP" }}
      />
    );

    const amountInput = container.querySelector<HTMLInputElement>('input[name="amount"]')!;
    const priceInput = container.querySelector<HTMLInputElement>('input[name="price"]')!;
    fireEvent.change(amountInput, { target: { value: "1.5" } });
    fireEvent.change(priceInput, { target: { value: "0.00000001" } });

    expect(screen.getByRole("alert")).toHaveTextContent(/too many decimal places/i);
    expect(screen.getByRole("button", { name: /continue/i })).toBeDisabled();

    // Valid exact 8-decimal product clears the alert and enables submit
    fireEvent.change(amountInput, { target: { value: "2" } });
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.getByRole("button", { name: /continue/i })).not.toBeDisabled();
  });

  it("blocks submit when amount * price is fractional for an indivisible quote asset", () => {
    const formAction = vi.fn();
    const { container } = render(
      <OrderForm
        formAction={formAction}
        initialFormData={null}
        giveAsset="PEPECASH"
        urlParams={{ type: "sell", quote: "RAREPEPE" }}
      />
    );

    const amountInput = container.querySelector<HTMLInputElement>('input[name="amount"]')!;
    const priceInput = container.querySelector<HTMLInputElement>('input[name="price"]')!;
    fireEvent.change(amountInput, { target: { value: "1.5" } });
    fireEvent.change(priceInput, { target: { value: "1" } });

    expect(screen.getByRole("alert")).toHaveTextContent(/must be a whole number/i);
    expect(screen.getByRole("button", { name: /continue/i })).toBeDisabled();

    // Exact whole-number product (0.5 * 2 = 1) is allowed
    fireEvent.change(amountInput, { target: { value: "0.5" } });
    fireEvent.change(priceInput, { target: { value: "2" } });
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.getByRole("button", { name: /continue/i })).not.toBeDisabled();
  });
});

describe("OrderForm balance limits", () => {
  const setup = (type: "buy" | "sell", quote: string) => {
    const { container } = render(
      <OrderForm formAction={vi.fn()} initialFormData={null} giveAsset="PEPECASH" urlParams={{ type, quote }} />
    );
    const amount = container.querySelector<HTMLInputElement>('input[name="amount"]')!;
    const price = container.querySelector<HTMLInputElement>('input[name="price"]')!;
    return {
      amount,
      set: (a: string, p: string) => {
        fireEvent.change(amount, { target: { value: a } });
        fireEvent.change(price, { target: { value: p } });
      },
      max: () => fireEvent.click(screen.getByRole("button", { name: /max/i })),
      submit: () => screen.getByRole("button", { name: /continue/i }),
    };
  };

  it("blocks selling more than the balance and allows exactly the balance", () => {
    const form = setup("sell", "XCP");
    form.set("500.00000001", "1");
    expect(screen.getByRole("alert")).toHaveTextContent("Insufficient PEPECASH balance. Available: 500");
    expect(form.submit()).toBeDisabled();

    form.set("500", "1");
    expect(screen.queryByRole("alert")).toBeNull();
    expect(form.submit()).not.toBeDisabled();
  });

  it("blocks buying when the total exceeds the quote balance", () => {
    const form = setup("buy", "XCP");
    form.set("101", "1");
    expect(screen.getByRole("alert")).toHaveTextContent("Insufficient XCP balance. Available: 100");
    expect(form.submit()).toBeDisabled();

    form.set("100", "1");
    expect(screen.queryByRole("alert")).toBeNull();
    expect(form.submit()).not.toBeDisabled();
  });

  it("does not hold an order giving BTC to the balance, since BTC is not escrowed", () => {
    const form = setup("buy", "BTC");
    form.set("10", "1");
    expect(screen.queryByRole("alert")).toBeNull();
    expect(form.submit()).not.toBeDisabled();
  });

  it.each([
    ["0.03", "3333.33333300"],
    ["0.7", "142.85714280"],
    ["0.00012345", "810044.4"],
    ["0.5", "200"],
  ])("fills a submittable buy Max at a price of %s", (price, expected) => {
    const form = setup("buy", "XCP");
    form.set("", price);
    form.max();
    expect(Number(form.amount.value)).toBe(Number(expected));
    expect(screen.queryByRole("alert")).toBeNull();
    expect(form.submit()).not.toBeDisabled();
  });
});
