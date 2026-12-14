import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import RemoveWalletPage from "../remove";
import ResetWalletPage from "../reset";

const PASSWORD = "synthetic-password";

const { params, navigate, wallet } = vi.hoisted(() => ({
  params: { value: { walletId: "wallet-1" } as Record<string, string | undefined> },
  navigate: vi.fn(),
  wallet: {
    wallets: [{ id: "wallet-1", name: "Wallet 1", type: "mnemonic" as const }],
    removeWallet: vi.fn(async () => {}),
    resetKeychain: vi.fn(async () => {}),
    verifyPassword: vi.fn(),
  },
}));

vi.mock("react-router", () => ({
  useNavigate: () => navigate,
  useParams: () => params.value,
}));
vi.mock("@/contexts/header-context", () => ({ useHeader: () => ({ setHeaderProps: vi.fn() }) }));
vi.mock("@/contexts/wallet-context", () => ({ useWallet: () => wallet }));

describe("RemoveWalletPage", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    params.value = { walletId: "wallet-1" };
  });

  it("disables controls and shows Removing while verification is pending", async () => {
    let resolveVerify!: (valid: boolean) => void;
    wallet.verifyPassword.mockImplementationOnce(() => new Promise((resolve) => { resolveVerify = resolve; }));

    render(<RemoveWalletPage />);
    fireEvent.change(screen.getByPlaceholderText("Confirm your password"), { target: { value: PASSWORD } });
    fireEvent.click(screen.getByRole("button", { name: "Remove Wallet 1" }));

    await waitFor(() => {
      expect(screen.getByPlaceholderText("Confirm your password")).toBeDisabled();
      expect(screen.getByRole("button", { name: "Remove Wallet 1" })).toBeDisabled();
      expect(screen.getByRole("button", { name: "Remove Wallet 1" })).toHaveTextContent("Removing…");
    });

    await act(async () => { resolveVerify(true); });
    await waitFor(() => expect(wallet.removeWallet).toHaveBeenCalledWith("wallet-1"));
  });

  it("surfaces rate-limit errors from verifyPassword instead of masking them", async () => {
    wallet.verifyPassword.mockRejectedValueOnce(new Error("Too many password attempts. Try again in 20 seconds."));
    render(<RemoveWalletPage />);
    fireEvent.change(screen.getByPlaceholderText("Confirm your password"), { target: { value: PASSWORD } });
    fireEvent.click(screen.getByRole("button", { name: "Remove Wallet 1" }));

    await screen.findByText("Too many password attempts. Try again in 20 seconds.");
    expect(wallet.removeWallet).not.toHaveBeenCalled();
  });
});

describe("ResetWalletPage", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("disables controls and shows Resetting while verification is pending", async () => {
    let resolveVerify!: (valid: boolean) => void;
    wallet.verifyPassword.mockImplementationOnce(() => new Promise((resolve) => { resolveVerify = resolve; }));

    render(<ResetWalletPage />);
    fireEvent.change(screen.getByPlaceholderText("Confirm your password"), { target: { value: PASSWORD } });
    fireEvent.click(screen.getByRole("button", { name: "Reset Wallet" }));

    await waitFor(() => {
      expect(screen.getByPlaceholderText("Confirm your password")).toBeDisabled();
      expect(screen.getByRole("button", { name: "Reset Wallet" })).toBeDisabled();
      expect(screen.getByRole("button", { name: "Reset Wallet" })).toHaveTextContent("Resetting…");
    });

    await act(async () => { resolveVerify(true); });
    await waitFor(() => expect(wallet.resetKeychain).toHaveBeenCalledWith(PASSWORD));
  });

  it("surfaces rate-limit errors from verifyPassword instead of masking them", async () => {
    wallet.verifyPassword.mockRejectedValueOnce(new Error("Too many password attempts. Try again in 25 seconds."));
    render(<ResetWalletPage />);
    fireEvent.change(screen.getByPlaceholderText("Confirm your password"), { target: { value: PASSWORD } });
    fireEvent.click(screen.getByRole("button", { name: "Reset Wallet" }));

    await screen.findByText("Too many password attempts. Try again in 25 seconds.");
    expect(wallet.resetKeychain).not.toHaveBeenCalled();
  });
});
