import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import CreateMnemonicPage from "../create-mnemonic";

const mockNavigate = vi.fn();
const mockSetHeaderProps = vi.fn();
const mockCreateMnemonicWallet = vi.fn();
const mockVerifyPassword = vi.fn();
const mockGenerateNewMnemonic = vi.fn();

vi.mock("react-router", () => ({
  useNavigate: () => mockNavigate,
}));

vi.mock("@/contexts/header-context", () => ({
  useHeader: () => ({
    setHeaderProps: mockSetHeaderProps,
  }),
}));

const mockKeychainExists = vi.hoisted(() => ({ value: false }));

vi.mock("@/contexts/wallet-context", () => ({
  useWallet: () => ({
    keychainExists: mockKeychainExists.value,
    createMnemonicWallet: mockCreateMnemonicWallet,
    verifyPassword: mockVerifyPassword,
  }),
}));

vi.mock("@/core/bitcoin/privateKey", () => ({
  generateNewMnemonic: () => mockGenerateNewMnemonic(),
}));

vi.mock("@/platform/fathom", () => ({
  analytics: {
    track: vi.fn(),
  },
}));

function getDisplayedMnemonic(): string {
  return screen
    .getAllByRole("listitem")
    .map((item) => item.textContent?.replace(/^\d+\.\s*/, "").trim())
    .join(" ");
}

describe("CreateMnemonicPage", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockGenerateNewMnemonic.mockReset();
    mockKeychainExists.value = false;
  });

  it("creates the wallet with the recovery phrase shown to the user", async () => {
    const savedMnemonic = "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about";
    const secondMnemonic = "legal winner thank year wave sausage worth useful legal winner thank yellow";
    mockGenerateNewMnemonic
      .mockReturnValueOnce(savedMnemonic)
      .mockReturnValueOnce(secondMnemonic);

    render(<CreateMnemonicPage />);

    fireEvent.click(screen.getByRole("button", { name: "Reveal recovery phrase" }));
    const displayedMnemonic = getDisplayedMnemonic();

    fireEvent.click(screen.getByLabelText(/I have saved my secret recovery phrase/i));
    fireEvent.change(screen.getByPlaceholderText("Create a password"), {
      target: { value: "TestPassword123!" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Continue" }));

    await waitFor(() => {
      expect(mockCreateMnemonicWallet).toHaveBeenCalledWith(displayedMnemonic, "TestPassword123!");
    });
  });

  it("does not render recovery phrase words into the DOM before reveal", () => {
    const secretMnemonic = "abandon ability able about above absent absorb abstract absurd abuse access accident";
    mockGenerateNewMnemonic.mockReturnValueOnce(secretMnemonic);

    render(<CreateMnemonicPage />);

    for (const word of secretMnemonic.split(" ")) {
      expect(screen.queryByText(word)).not.toBeInTheDocument();
    }

    fireEvent.click(screen.getByRole("button", { name: "Reveal recovery phrase" }));
    expect(getDisplayedMnemonic()).toBe(secretMnemonic);
  });

  it("surfaces rate-limit errors from verifyPassword without crashing when adding to an existing keychain", async () => {
    mockKeychainExists.value = true;
    mockGenerateNewMnemonic.mockReturnValueOnce(
      "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about"
    );
    mockVerifyPassword.mockRejectedValueOnce(new Error("Too many password attempts. Try again in 42 seconds."));

    render(<CreateMnemonicPage />);
    fireEvent.click(screen.getByRole("button", { name: "Reveal recovery phrase" }));
    fireEvent.click(screen.getByLabelText(/I have saved my secret recovery phrase/i));
    fireEvent.change(screen.getByPlaceholderText("Confirm your password"), {
      target: { value: "TestPassword123!" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Continue" }));

    await screen.findByText("Too many password attempts. Try again in 42 seconds.");
    expect(mockCreateMnemonicWallet).not.toHaveBeenCalled();
  });
});
