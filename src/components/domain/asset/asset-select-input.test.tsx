import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import "@testing-library/jest-dom/vitest";
import { asDisplayUnits } from '@/core/numeric';
import { AssetSelectInput } from "./asset-select-input";

// Mock settings - use vi.hoisted for variables used in vi.mock factory
const mockSettingsState = vi.hoisted(() => ({
  settings: {
    pinnedAssets: ["BTC", "XCP", "PEPECASH"],
  } as { pinnedAssets: string[] } | null,
}));

vi.mock("@/contexts/settings-context", () => ({
  useSettings: () => ({
    settings: mockSettingsState.settings,
  }),
}));

vi.mock("@/components/icons", () => ({
  FiChevronDown: ({ className }: any) => (
    <div data-testid="chevron-down" className={className} />
  ),
  FaSpinner: ({ className }: any) => (
    <div data-testid="spinner" className={className} />
  ),
  FaCheck: ({ className }: any) => (
    <div data-testid="check-icon" className={className} />
  ),
}));

// Mock fetch
global.fetch = vi.fn();

describe("AssetSelectInput", () => {
  const defaultProps = {
    selectedAsset: "",
    onChange: vi.fn(),
    label: "Select Asset",
  };

  beforeEach(() => {
    vi.clearAllMocks();
    (global.fetch as any).mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({
        result: [
          {
            asset: "XCP",
            description: "Counterparty",
            supply_normalized: asDisplayUnits("2600000"),
          },
          {
            asset: "PEPECASH",
            description: "Pepe Cash",
            supply_normalized: asDisplayUnits("1000000000"),
          },
        ],
      }),
    });
  });

  it("should render with label", () => {
    render(<AssetSelectInput {...defaultProps} />);

    expect(screen.getByText("Select Asset")).toBeInTheDocument();
  });

  it("should show required asterisk when required", () => {
    render(<AssetSelectInput {...defaultProps} required />);

    expect(screen.getByText("*")).toBeInTheDocument();
    expect(screen.getByText("*")).toHaveClass("text-red-500");
  });

  it("should render input field", () => {
    render(<AssetSelectInput {...defaultProps} />);

    const input = screen.getByRole("combobox");
    expect(input).toBeInTheDocument();
  });

  it("should display selected asset", () => {
    render(<AssetSelectInput {...defaultProps} selectedAsset="BTC" />);

    const input = screen.getByRole("combobox");
    expect(input).toHaveValue("BTC");
  });

  it("should show help text when showHelpText is true", () => {
    render(<AssetSelectInput {...defaultProps} showHelpText />);

    expect(
      screen.getByText("Search and select an asset by name or symbol"),
    ).toBeInTheDocument();
  });

  it("should show custom description when provided", () => {
    render(
      <AssetSelectInput
        {...defaultProps}
        showHelpText
        description="Custom help text"
      />,
    );

    expect(screen.getByText("Custom help text")).toBeInTheDocument();
  });

  it("should render dropdown button", () => {
    render(<AssetSelectInput {...defaultProps} />);

    const button = screen.getByRole("button");
    expect(button).toBeInTheDocument();
    expect(screen.getByTestId("chevron-down")).toBeInTheDocument();
  });

  it("should show pinned assets when dropdown clicked", async () => {
    render(<AssetSelectInput {...defaultProps} />);

    // Click the button to trigger dropdown
    const button = screen.getByRole("button");
    fireEvent.click(button);

    // Clicking the button should expand the dropdown
    expect(button).toHaveAttribute("aria-expanded", "true");
  });

  it("should search for assets when typing", async () => {
    render(<AssetSelectInput {...defaultProps} />);

    const input = screen.getByRole("combobox");
    fireEvent.change(input, { target: { value: "XCP" } });

    // Wait for debounce
    await waitFor(
      () => {
        expect(global.fetch).toHaveBeenCalledWith(
          "https://api.xcp.io/v2/assets?query=XCP&limit=20",
          expect.objectContaining({ signal: expect.any(AbortSignal) }),
        );
      },
      { timeout: 1000 },
    );
  });

  it("should not search with less than 2 characters", async () => {
    render(<AssetSelectInput {...defaultProps} />);

    const input = screen.getByRole("combobox");
    fireEvent.change(input, { target: { value: "X" } });

    // Wait a bit and check fetch was not called
    await new Promise((resolve) => setTimeout(resolve, 400));
    expect(global.fetch).not.toHaveBeenCalled();
  });

  it("should display search results", async () => {
    render(<AssetSelectInput {...defaultProps} />);

    const input = screen.getByRole("combobox");
    fireEvent.change(input, { target: { value: "XCP" } });

    await waitFor(
      () => {
        const options = screen.getAllByRole("option");
        expect(options).toHaveLength(2);
        expect(screen.getByText("XCP")).toBeInTheDocument();
        expect(screen.getByText("PEPECASH")).toBeInTheDocument();
      },
      { timeout: 1000 },
    );
  });

  it("should handle API error gracefully", async () => {
    const consoleError = vi
      .spyOn(console, "error")
      .mockImplementation(() => {});
    (global.fetch as any).mockRejectedValue(new Error("API Error"));

    render(<AssetSelectInput {...defaultProps} />);

    const input = screen.getByRole("combobox");
    fireEvent.change(input, { target: { value: "XCP" } });

    await waitFor(
      () => {
        expect(consoleError).toHaveBeenCalledWith(
          "Failed to fetch assets:",
          expect.any(Error),
        );
      },
      { timeout: 1000 },
    );

    consoleError.mockRestore();
  });

  it("should debounce search queries", async () => {
    render(<AssetSelectInput {...defaultProps} />);

    const input = screen.getByRole("combobox");

    // Type quickly - simulating rapid typing
    fireEvent.change(input, { target: { value: "X" } });
    fireEvent.change(input, { target: { value: "XC" } });
    fireEvent.change(input, { target: { value: "XCP" } });

    // Immediately after typing, fetch should not be called
    expect(global.fetch).not.toHaveBeenCalled();

    // Wait for debounce delay (300ms) plus a bit extra
    await new Promise((resolve) => setTimeout(resolve, 400));

    // Should only call once with final value
    expect(global.fetch).toHaveBeenCalledTimes(1);
    expect(global.fetch).toHaveBeenCalledWith(
      "https://api.xcp.io/v2/assets?query=XCP&limit=20",
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
  });

  it("should show asset icon for selected asset", () => {
    render(<AssetSelectInput {...defaultProps} selectedAsset="BTC" />);

    const icon = screen.getByAltText("BTC icon");
    expect(icon).toBeInTheDocument();
    expect(icon).toHaveAttribute("src", "https://cdn.xcp.io/img/icon/BTC");
  });

  it("should handle image error", () => {
    render(<AssetSelectInput {...defaultProps} selectedAsset="INVALID" />);

    const icon = screen.getByAltText("INVALID icon");
    fireEvent.error(icon);

    expect(icon.style.display).toBe("none");
  });

  it("should apply correct styles to input", () => {
    render(<AssetSelectInput {...defaultProps} />);

    const input = screen.getByRole("combobox");
    expect(input).toHaveClass("uppercase");
    expect(input).toHaveClass("w-full");
    expect(input).toHaveClass("border");
    expect(input).toHaveClass("rounded-md");
    expect(input).toHaveClass("bg-gray-50");
  });

  it("should apply different padding with/without selected asset", () => {
    const { rerender } = render(<AssetSelectInput {...defaultProps} />);

    let input = screen.getByRole("combobox");
    expect(input).toHaveClass("pl-3");

    rerender(<AssetSelectInput {...defaultProps} selectedAsset="BTC" />);

    input = screen.getByRole("combobox");
    expect(input).toHaveClass("pl-10");
  });

  it("should clear assets when query is cleared", async () => {
    render(<AssetSelectInput {...defaultProps} />);

    const input = screen.getByRole("combobox");

    // Type to search
    fireEvent.change(input, { target: { value: "XCP" } });

    // Wait for search to complete
    await waitFor(() => {
      expect(global.fetch).toHaveBeenCalled();
    });

    // Wait for results to show
    await waitFor(() => {
      const options = screen.getAllByRole("option");
      expect(options.length).toBeGreaterThan(0);
    });

    // Clear input
    fireEvent.change(input, { target: { value: "" } });

    // Wait for dropdown to close
    await waitFor(() => {
      const options = screen.queryAllByRole("option");
      expect(options).toHaveLength(0);
    });
  });

  it("should handle empty pinned assets", () => {
    const originalSettings = mockSettingsState.settings;
    mockSettingsState.settings = { pinnedAssets: [] };

    render(<AssetSelectInput {...defaultProps} />);

    const button = screen.getByRole("button");
    fireEvent.click(button);

    // Should not show any options
    const options = screen.queryAllByRole("option");
    expect(options).toHaveLength(0);

    // Reset for other tests
    mockSettingsState.settings = originalSettings;
  });

  it("should handle null settings", () => {
    // Set settings to null for this test
    const originalSettings = mockSettingsState.settings;
    mockSettingsState.settings = null;

    render(<AssetSelectInput {...defaultProps} />);

    const button = screen.getByRole("button");
    fireEvent.click(button);

    // Should not crash and not show options
    const options = screen.queryAllByRole("option");
    expect(options).toHaveLength(0);

    // Reset for other tests
    mockSettingsState.settings = originalSettings;
  });

  it("should uppercase input value", () => {
    render(<AssetSelectInput {...defaultProps} />);

    const input = screen.getByRole("combobox");
    fireEvent.change(input, { target: { value: "xcp" } });

    // Component should handle uppercase transformation via CSS
    expect(input).toHaveClass("uppercase");
  });

  it("should show dropdown options with correct styling", async () => {
    render(<AssetSelectInput {...defaultProps} />);

    const input = screen.getByRole("combobox");
    fireEvent.change(input, { target: { value: "XCP" } });

    // Wait for search and dropdown to appear
    await waitFor(() => {
      expect(global.fetch).toHaveBeenCalled();
    });

    await waitFor(() => {
      const optionsList = screen.getByRole("listbox");
      expect(optionsList).toBeInTheDocument();
      expect(optionsList).toHaveClass("absolute");
      expect(optionsList).toHaveClass("z-10");
      expect(optionsList).toHaveClass("max-h-60");
      expect(optionsList).toHaveClass("overflow-auto");
    });
  });

  it("should handle rapid dropdown clicks", () => {
    render(<AssetSelectInput {...defaultProps} />);

    const button = screen.getByRole("button");

    // Click multiple times rapidly
    fireEvent.click(button);
    fireEvent.click(button);
    fireEvent.click(button);

    // Verify the button still exists and is clickable
    expect(button).toBeInTheDocument();
    expect(button).not.toBeDisabled();
  });

  it("clears the loading spinner after a 10-second request timeout", async () => {
    vi.useFakeTimers();
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      (global.fetch as any).mockImplementation((_url: string, init?: RequestInit) => new Promise((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")), { once: true });
      }));

      render(<AssetSelectInput {...defaultProps} />);
      fireEvent.change(screen.getByRole("combobox"), { target: { value: "XCP" } });

      await act(async () => {
        await vi.advanceTimersByTimeAsync(300);
      });
      expect(screen.getByTestId("spinner")).toBeInTheDocument();

      await act(async () => {
        await vi.advanceTimersByTimeAsync(10_000);
      });
      expect(screen.queryByTestId("spinner")).not.toBeInTheDocument();
      expect(screen.getByTestId("chevron-down")).toBeInTheDocument();
    } finally {
      consoleError.mockRestore();
      vi.useRealTimers();
    }
  });

  it("clears the loading spinner when the query is cleared mid-search", async () => {
    vi.useFakeTimers();
    try {
      (global.fetch as any).mockImplementation(() => new Promise(() => {}));

      render(<AssetSelectInput {...defaultProps} />);
      const input = screen.getByRole("combobox");
      fireEvent.change(input, { target: { value: "XCP" } });

      await act(async () => {
        await vi.advanceTimersByTimeAsync(300);
      });
      expect(screen.getByTestId("spinner")).toBeInTheDocument();

      fireEvent.change(input, { target: { value: "" } });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(300);
      });
      expect(screen.queryByTestId("spinner")).not.toBeInTheDocument();
      expect(screen.getByTestId("chevron-down")).toBeInTheDocument();
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not abort and fire the first search twice", async () => {
    vi.useFakeTimers();
    try {
      render(<AssetSelectInput {...defaultProps} />);
      fireEvent.change(screen.getByRole("combobox"), { target: { value: "XCP" } });

      await act(async () => {
        await vi.advanceTimersByTimeAsync(300);
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(400);
      });
      expect(global.fetch).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("treats non-OK HTTP responses as failures instead of silently parsing error payloads", async () => {
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    (global.fetch as any).mockResolvedValue({
      ok: false,
      status: 503,
      json: async () => ({ result: [{ asset: "SHOULD_NOT_SHOW" }] }),
    });

    render(<AssetSelectInput {...defaultProps} />);
    fireEvent.change(screen.getByRole("combobox"), { target: { value: "XCP" } });

    await waitFor(() => {
      expect(consoleError).toHaveBeenCalledWith("Failed to fetch assets:", expect.any(Error));
    });
    expect(screen.queryByText("SHOULD_NOT_SHOW")).not.toBeInTheDocument();
    consoleError.mockRestore();
  });
});
