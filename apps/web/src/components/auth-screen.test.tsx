import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { login, setupOwner } from "@/lib/auth";
import { AuthScreen } from "./auth-screen";

vi.mock("@/lib/auth", () => ({ login: vi.fn(), setupOwner: vi.fn() }));
const session = { sessionId: "a".repeat(32), user: { id: "owner", householdId: "home", name: "Asha", email: "asha@example.com", role: "owner" as const }, expiresAt: "2027-01-01T00:00:00Z" };

beforeEach(() => { vi.clearAllMocks(); vi.mocked(login).mockResolvedValue(session); vi.mocked(setupOwner).mockResolvedValue(session); });
afterEach(cleanup);

describe("AuthScreen", () => {
  it("signs in with native password-manager fields with continuing access", async () => {
    const accepted = vi.fn();
    render(<AuthScreen setupRequired={false} setupAvailable onAuthenticated={accepted} />);
    expect(screen.queryByRole("checkbox")).not.toBeInTheDocument();
    expect(screen.getByText(/Stay signed in until you sign out/)).toBeInTheDocument();
    expect(screen.getByLabelText("Email")).toHaveAttribute("autocomplete", "username");
    expect(screen.getByLabelText("Password", { exact: true })).toHaveAttribute("autocomplete", "current-password");
    expect(screen.getByLabelText("Password", { exact: true })).not.toHaveAttribute("minlength");
    await userEvent.type(screen.getByLabelText("Email"), "asha@example.com");
    await userEvent.type(screen.getByLabelText("Password", { exact: true }), "my-long-password");
    await userEvent.click(screen.getByRole("button", { name: "Sign in" }));
    expect(login).toHaveBeenCalledWith({ email: "asha@example.com", password: "my-long-password" });
    expect(accepted).toHaveBeenCalledWith(session);
  });

  it("accepts an ordinary eight-character setup password without composition requirements", async () => {
    const accepted = vi.fn();
    render(<AuthScreen setupRequired setupAvailable onAuthenticated={accepted} />);
    const password = screen.getByLabelText("Password", { exact: true });
    const confirmation = screen.getByLabelText("Confirm password");
    for (const field of [password, confirmation]) {
      expect(field).toHaveAttribute("minlength", "8");
      expect(field).toHaveAttribute("maxlength", "128");
      expect(field).not.toHaveAttribute("pattern");
    }
    expect(screen.getByText(/Use 8–128 characters/)).toBeInTheDocument();
    await userEvent.type(screen.getByLabelText("Your name"), "Asha");
    await userEvent.type(screen.getByLabelText("Email"), "asha@example.com");
    await userEvent.type(password, "onlytext");
    await userEvent.type(confirmation, "onlytext");
    await userEvent.type(screen.getByLabelText("Home setup code"), "trusted-setup-code");
    await userEvent.click(screen.getByRole("button", { name: "Set up your home" }));
    expect(setupOwner).toHaveBeenCalledWith({ name: "Asha", email: "asha@example.com", password: "onlytext", setupToken: "trusted-setup-code" });
    expect(accepted).toHaveBeenCalledWith(session);
  });

  it("preserves the form on a failed login so the member can retry", async () => {
    vi.mocked(login).mockRejectedValueOnce(new Error("Email or password is incorrect."));
    render(<AuthScreen setupRequired={false} setupAvailable onAuthenticated={vi.fn()} />);
    await userEvent.type(screen.getByLabelText("Email"), "asha@example.com");
    await userEvent.type(screen.getByLabelText("Password", { exact: true }), "my-long-password");
    await userEvent.click(screen.getByRole("button", { name: "Sign in" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Email or password is incorrect.");
    expect(screen.getByLabelText("Email")).toHaveValue("asha@example.com");
    expect(screen.getByLabelText("Password", { exact: true })).toHaveValue("my-long-password");
    await userEvent.click(screen.getByRole("button", { name: "Sign in" }));
    expect(login).toHaveBeenCalledTimes(2);
  });

  it("shows an explicit password visibility control without changing its value", async () => {
    render(<AuthScreen setupRequired={false} setupAvailable onAuthenticated={vi.fn()} />);
    await userEvent.type(screen.getByLabelText("Password", { exact: true }), "my-long-password");
    await userEvent.click(screen.getByRole("button", { name: "Show password" }));
    expect(screen.getByLabelText("Password", { exact: true })).toHaveAttribute("type", "text");
    expect(screen.getByLabelText("Password", { exact: true })).toHaveValue("my-long-password");
  });

  it("requires matching setup passwords before establishing the owner", async () => {
    render(<AuthScreen setupRequired setupAvailable onAuthenticated={vi.fn()} />);
    await userEvent.type(screen.getByLabelText("Your name"), "Asha");
    await userEvent.type(screen.getByLabelText("Email"), "asha@example.com");
    await userEvent.type(screen.getByLabelText("Password", { exact: true }), "my-long-password");
    await userEvent.type(screen.getByLabelText("Confirm password"), "different-password");
    await userEvent.type(screen.getByLabelText("Home setup code"), "trusted-setup-code");
    await userEvent.click(screen.getByRole("button", { name: "Set up your home" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Passwords do not match.");
    expect(setupOwner).not.toHaveBeenCalled();
    await userEvent.clear(screen.getByLabelText("Confirm password"));
    await userEvent.type(screen.getByLabelText("Confirm password"), "my-long-password");
    await userEvent.click(screen.getByRole("button", { name: "Set up your home" }));
    expect(setupOwner).toHaveBeenCalledWith({ name: "Asha", email: "asha@example.com", password: "my-long-password", setupToken: "trusted-setup-code" });
  });

  it("explains unavailable setup and prevents an unusable submit", () => {
    render(<AuthScreen setupRequired setupAvailable={false} onAuthenticated={vi.fn()} />);
    expect(screen.getByRole("status")).toHaveTextContent("setup");
    expect(screen.queryByRole("button", { name: "Set up your home" })).not.toBeInTheDocument();
  });

  it("can sign in after a setup response was lost and retry reports an existing home", async () => {
    vi.mocked(setupOwner).mockRejectedValueOnce(new Error("This home is already set up. Sign in instead."));
    render(<AuthScreen setupRequired setupAvailable onAuthenticated={vi.fn()} />);
    await userEvent.type(screen.getByLabelText("Your name"), "Asha");
    await userEvent.type(screen.getByLabelText("Email"), "asha@example.com");
    await userEvent.type(screen.getByLabelText("Password", { exact: true }), "my-long-password");
    await userEvent.type(screen.getByLabelText("Confirm password"), "my-long-password");
    await userEvent.type(screen.getByLabelText("Home setup code"), "trusted-setup-code");
    await userEvent.click(screen.getByRole("button", { name: "Set up your home" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("already set up");
    await userEvent.click(screen.getByRole("button", { name: "Sign in instead" }));
    expect(screen.getByLabelText("Email")).toHaveValue("asha@example.com");
    await userEvent.click(screen.getByRole("button", { name: "Sign in" }));
    expect(login).toHaveBeenCalledWith({ email: "asha@example.com", password: "my-long-password" });
  });

  it("shows rejected local reconciliation and keeps credentials for retry", async () => {
    render(<AuthScreen setupRequired={false} setupAvailable message="Sign in again to keep your saved changes." onAuthenticated={vi.fn().mockRejectedValue(new Error("Finish saving local changes first."))} />);
    await userEvent.type(screen.getByLabelText("Email"), "asha@example.com");
    await userEvent.type(screen.getByLabelText("Password", { exact: true }), "my-long-password");
    await userEvent.click(screen.getByRole("button", { name: "Sign in" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Finish saving local changes first.");
    expect(screen.getByLabelText("Password", { exact: true })).toHaveValue("my-long-password");
  });
});

it("preserves only the opaque allowlisted consent intent across sign-in", async () => {
  const intent = "c".repeat(32);
  window.history.replaceState(null, "", `/api/oauth/consent?connect=${intent}&redirect=https://evil.example`);
  try {
    const accepted = vi.fn();
    render(<AuthScreen setupRequired={false} setupAvailable onAuthenticated={accepted} />);
    expect(screen.getByText(/Signing in does not approve access/)).toBeInTheDocument();
    await userEvent.type(screen.getByLabelText("Email"), "asha@example.com");
    await userEvent.type(screen.getByLabelText("Password", { exact: true }), "my-long-password");
    await userEvent.click(screen.getByRole("button", { name: "Sign in" }));
    expect(accepted).toHaveBeenCalledWith(session);
    expect(window.location.pathname).toBe("/api/oauth/consent");
    expect(new URLSearchParams(window.location.search).get("connect")).toBe(intent);
    expect(login).toHaveBeenCalledWith({ email: "asha@example.com", password: "my-long-password" });
  } finally { window.history.replaceState(null, "", "/"); }
});
