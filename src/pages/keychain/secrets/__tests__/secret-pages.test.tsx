/**
 * The reveal screens hand the password to the background with the request for the secret, and show
 * what comes back. They never check the password themselves, and a wrong one reveals nothing and
 * switches no wallet.
 */
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import ShowPassphrasePage from "../show-passphrase";
import ShowPrivateKeyPage from "../show-private-key";

const MNEMONIC = "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about";
const WIF = "KyZpNDKnfs94vbrwhJneDi77V6jF64PWPF8x5cdJb8ifgg2DUc9d";
const PASSWORD = "synthetic-password";

const { params, wallet, clipboard } = vi.hoisted(() => ({
  params: { value: {} as Record<string, string | undefined> },
  wallet: {
    revealSecret: vi.fn(),
    selectWallet: vi.fn(async () => {}),
    wallets: [] as { id: string; type: string }[],
  },
  clipboard: {
    copy: vi.fn(async () => true),
    isCopied: vi.fn(() => false),
  },
}));

vi.mock("react-router", () => ({
  useNavigate: () => vi.fn(),
  useParams: () => params.value,
}));
vi.mock("@/contexts/header-context", () => ({ useHeader: () => ({ setHeaderProps: vi.fn() }) }));
vi.mock("@/contexts/wallet-context", () => ({ useWallet: () => wallet }));
vi.mock("@/hooks/useCopyToClipboard", () => ({ useCopyToClipboard: () => clipboard }));

function submit(buttonName: string) {
  fireEvent.change(screen.getByPlaceholderText("Enter your password"), { target: { value: PASSWORD } });
  fireEvent.click(screen.getByRole("button", { name: buttonName }));
}

describe("recovery phrase screen", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    params.value = { walletId: "wallet-1" };
  });

  it("shows the phrase the background returns for the password, then selects the wallet", async () => {
    wallet.revealSecret.mockResolvedValue(MNEMONIC);
    render(<ShowPassphrasePage />);
    submit("Show Recovery Phrase");

    await waitFor(() => expect(screen.getAllByRole("listitem")).toHaveLength(12));
    expect(wallet.revealSecret).toHaveBeenCalledWith({ walletId: "wallet-1", password: PASSWORD, kind: "mnemonic" });
    expect(wallet.selectWallet).toHaveBeenCalledWith("wallet-1");
  });

  it("reveals nothing and switches nothing for a wrong password", async () => {
    wallet.revealSecret.mockResolvedValue(null);
    render(<ShowPassphrasePage />);
    submit("Show Recovery Phrase");

    await screen.findByText("Incorrect password.");
    expect(screen.getByPlaceholderText("Enter your password")).toHaveValue("");
    expect(screen.queryAllByRole("listitem")).toHaveLength(0);
    expect(wallet.selectWallet).not.toHaveBeenCalled();
  });

  it("does not display the phrase if the window blurs while verification is in flight", async () => {
    let resolveReveal!: (value: string | null) => void;
    wallet.revealSecret.mockImplementationOnce(() => new Promise((resolve) => { resolveReveal = resolve; }));

    render(<ShowPassphrasePage />);
    submit("Show Recovery Phrase");
    await waitFor(() => expect(screen.getByPlaceholderText("Enter your password")).toBeDisabled());

    act(() => { window.dispatchEvent(new Event("blur")); });
    await act(async () => { resolveReveal(MNEMONIC); });

    await waitFor(() => expect(screen.getByPlaceholderText("Enter your password")).toBeEnabled());
    expect(screen.queryAllByRole("listitem")).toHaveLength(0);
    expect(screen.getByPlaceholderText("Enter your password")).toHaveValue("");
  });

  afterEach(() => {
    vi.useRealTimers();
    Object.defineProperty(document, "visibilityState", { configurable: true, value: "visible" });
  });

  it("reveals nothing and surfaces rate-limit message when the background throttles attempts", async () => {
    wallet.revealSecret.mockRejectedValue(new Error("Too many password attempts. Try again in 45 seconds."));
    render(<ShowPassphrasePage />);
    submit("Show Recovery Phrase");

    await screen.findByText("Too many password attempts. Try again in 45 seconds.");
    expect(screen.queryAllByRole("listitem")).toHaveLength(0);
    expect(wallet.selectWallet).not.toHaveBeenCalled();
  });

  it("reveals nothing and masks generic background errors", async () => {
    wallet.revealSecret.mockRejectedValue(new Error("Wallet not found"));
    render(<ShowPassphrasePage />);
    submit("Show Recovery Phrase");

    await screen.findByText("Incorrect password or failed to reveal recovery phrase.");
    expect(screen.queryAllByRole("listitem")).toHaveLength(0);
    expect(wallet.selectWallet).not.toHaveBeenCalled();
  });

  it("disables input and shows Verifying while password verification is pending", async () => {
    let resolveReveal!: (value: string | null) => void;
    wallet.revealSecret.mockImplementationOnce(() => new Promise((resolve) => { resolveReveal = resolve; }));

    render(<ShowPassphrasePage />);
    submit("Show Recovery Phrase");

    await waitFor(() => {
      expect(screen.getByPlaceholderText("Enter your password")).toBeDisabled();
      expect(screen.getByRole("button", { name: "Show Recovery Phrase" })).toBeDisabled();
      expect(screen.getByRole("button", { name: "Show Recovery Phrase" })).toHaveTextContent("Verifying…");
    });

    await act(async () => { resolveReveal(MNEMONIC); });
    await waitFor(() => expect(screen.getAllByRole("listitem")).toHaveLength(12));
  });

  it("auto-hides the revealed phrase on tab hide, window blur, and 60s timeout", async () => {
    wallet.revealSecret.mockResolvedValue(MNEMONIC);
    const { unmount } = render(<ShowPassphrasePage />);
    submit("Show Recovery Phrase");
    await waitFor(() => expect(screen.getAllByRole("listitem")).toHaveLength(12));

    // Visibility hidden clears the phrase and returns to the password form.
    act(() => {
      Object.defineProperty(document, "visibilityState", { configurable: true, value: "hidden" });
      document.dispatchEvent(new Event("visibilitychange"));
    });
    await screen.findByPlaceholderText("Enter your password");
    expect(screen.queryAllByRole("listitem")).toHaveLength(0);
    Object.defineProperty(document, "visibilityState", { configurable: true, value: "visible" });

    // Window blur clears the phrase.
    submit("Show Recovery Phrase");
    await waitFor(() => expect(screen.getAllByRole("listitem")).toHaveLength(12));
    act(() => { window.dispatchEvent(new Event("blur")); });
    await screen.findByPlaceholderText("Enter your password");
    expect(screen.queryAllByRole("listitem")).toHaveLength(0);
    unmount();

    // 60s auto-hide timeout clears the phrase.
    vi.useFakeTimers({ shouldAdvanceTime: true });
    render(<ShowPassphrasePage />);
    submit("Show Recovery Phrase");
    await waitFor(() => expect(screen.getAllByRole("listitem")).toHaveLength(12));
    await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
    expect(screen.getByPlaceholderText("Enter your password")).toBeInTheDocument();
    expect(screen.queryAllByRole("listitem")).toHaveLength(0);
  });
});

describe("private key screen", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    wallet.wallets = [{ id: "mnemonic-1", type: "mnemonic" }, { id: "key-1", type: "privateKey" }];
  });

  it("asks for the key at the address path of a mnemonic wallet", async () => {
    params.value = { walletId: "mnemonic-1", addressPath: "m/84'/0'/0'/0/0" };
    wallet.revealSecret.mockResolvedValue(WIF);
    render(<ShowPrivateKeyPage />);
    submit("Show Private Key");

    await screen.findByText(WIF);
    expect(wallet.revealSecret).toHaveBeenCalledWith({
      walletId: "mnemonic-1", password: PASSWORD, kind: "privateKey", path: "m/84'/0'/0'/0/0",
    });
    expect(wallet.selectWallet).toHaveBeenCalledWith("mnemonic-1");
  });

  it("asks for a private-key wallet's own key without a path", async () => {
    params.value = { walletId: "key-1" };
    wallet.revealSecret.mockResolvedValue(WIF);
    render(<ShowPrivateKeyPage />);
    submit("Show Private Key");

    await screen.findByText(WIF);
    expect(wallet.revealSecret).toHaveBeenCalledWith({ walletId: "key-1", password: PASSWORD, kind: "privateKey" });
  });

  it("says the path is missing only when the background got past the password", async () => {
    params.value = { walletId: "mnemonic-1" };
    wallet.revealSecret.mockResolvedValueOnce(null);
    render(<ShowPrivateKeyPage />);
    submit("Show Private Key");
    await screen.findByText("Incorrect password.");

    wallet.revealSecret.mockRejectedValueOnce(new Error("The address derivation path is missing"));
    submit("Show Private Key");
    await screen.findByText("Address derivation path is missing.");
    expect(screen.queryByText(WIF)).toBeNull();
    expect(wallet.selectWallet).not.toHaveBeenCalled();
  });

  it("renders the revealed private key as display-only text and copies only from the explicit Copy button", async () => {
    params.value = { walletId: "key-1" };
    wallet.revealSecret.mockResolvedValue(WIF);
    render(<ShowPrivateKeyPage />);
    submit("Show Private Key");

    const keyDisplay = await screen.findByTestId("private-key-display");
    expect(keyDisplay.tagName).not.toBe("BUTTON");
    expect(keyDisplay).toHaveTextContent(WIF);
    // Selectable, so the key can still be copied by hand if the clipboard is unavailable.
    expect(keyDisplay).toHaveClass("select-all");
    expect(keyDisplay).not.toHaveClass("select-none");

    fireEvent.click(keyDisplay);
    expect(clipboard.copy).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "Copy Private Key" }));
    expect(clipboard.copy).toHaveBeenCalledWith(WIF);
  });

  it("disables input and shows Verifying while private key verification is pending", async () => {
    params.value = { walletId: "key-1" };
    let resolveReveal!: (value: string | null) => void;
    wallet.revealSecret.mockImplementationOnce(() => new Promise((resolve) => { resolveReveal = resolve; }));

    render(<ShowPrivateKeyPage />);
    submit("Show Private Key");

    await waitFor(() => {
      expect(screen.getByPlaceholderText("Enter your password")).toBeDisabled();
      expect(screen.getByRole("button", { name: "Show Private Key" })).toBeDisabled();
      expect(screen.getByRole("button", { name: "Show Private Key" })).toHaveTextContent("Verifying…");
    });

    await act(async () => { resolveReveal(WIF); });
    await screen.findByText(WIF);
  });

  it("auto-hides the revealed private key on window blur", async () => {
    params.value = { walletId: "key-1" };
    wallet.revealSecret.mockResolvedValue(WIF);
    render(<ShowPrivateKeyPage />);
    submit("Show Private Key");
    await screen.findByText(WIF);

    act(() => { window.dispatchEvent(new Event("blur")); });
    await screen.findByPlaceholderText("Enter your password");
    expect(screen.queryByText(WIF)).not.toBeInTheDocument();
  });
});
