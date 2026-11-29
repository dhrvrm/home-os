import Dexie from "dexie";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getAuthStatus, logout, type AuthSession, type AuthStatus } from "@/lib/auth";
import { APIError } from "@/lib/api";
import { createLocalItem } from "@/offline/commands";
import { homeOSDatabase } from "@/offline/db";
import { loadInventoryCache, saveInventoryCache } from "@/lib/inventory-cache";
import { AuthGate } from "./auth-gate";
import { readSavedSession, saveSession, setDataOwner } from "./session";
import { ACCESS_BOUNDARY_KEY, publishAccessBoundary, readAccessBoundary, resumeHouseholdWork, runHouseholdWork } from "./work";

const alice: AuthSession = { sessionId: "a".repeat(32), user: { id: "alice", householdId: "home", name: "Alice", email: "alice@example.com", role: "member" }, expiresAt: null };
const bob: AuthSession = { sessionId: "b".repeat(32), user: { id: "bob", householdId: "home", name: "Bob", email: "bob@example.com", role: "member" }, expiresAt: null };

vi.mock("@/lib/auth", () => ({ getAuthStatus: vi.fn(), logout: vi.fn() }));
vi.mock("@/components/inventory-app", () => ({ InventoryApp: ({ session, onLogout }: { session: AuthSession; onLogout: () => Promise<void> }) => <div>Open {session.user.name}<input aria-label="Unsaved note" defaultValue="" /><button onClick={() => void onLogout().catch(() => {})}>Sign out test</button></div> }));
vi.mock("@/components/auth-screen", () => ({ AuthScreen: ({ setupRequired, onAuthenticated, message }: { setupRequired: boolean; onAuthenticated: (session: AuthSession) => Promise<void>; message?: string }) => <div>{setupRequired ? "Set up test" : "Sign in test"}<p>{message}</p><input aria-label="Sign-in email" /><input aria-label="Sign-in password" type="password" /><button onClick={() => void onAuthenticated(alice).catch(() => {})}>Sign in Alice</button><button onClick={() => void onAuthenticated(bob).catch(() => {})}>Sign in Bob</button></div> }));

beforeEach(async () => {
  vi.mocked(getAuthStatus).mockReset();
  vi.mocked(logout).mockReset().mockResolvedValue(undefined);
  vi.spyOn(navigator, "onLine", "get").mockReturnValue(true);
  localStorage.clear();
  sessionStorage.clear();
  resumeHouseholdWork();
  await homeOSDatabase.delete();
  await homeOSDatabase.open();
});
afterEach(async () => { cleanup(); await homeOSDatabase.delete(); localStorage.clear(); sessionStorage.clear(); resumeHouseholdWork(); vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

async function queueAliceWork() {
  setDataOwner(alice.user);
  await createLocalItem(homeOSDatabase, { name: "Alice soap" });
}

describe("member access gate", () => {
  it("requires explicit discard for a retained uncertain financial save even with an empty inventory outbox", async () => {
    setDataOwner(alice.user);
    await homeOSDatabase.householdCache.put({ key: JSON.stringify(["home", "alice", "ledger:attempt:v1"]), householdId: "home", memberId: "alice", data: { phase: "unknown", command: { action: "comment", operationId: "money-op", entryId: "e", expectedVersion: 1, text: "Dinner" } }, savedAt: new Date().toISOString() });
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
    vi.mocked(getAuthStatus).mockResolvedValue({ setupRequired: false, setupAvailable: true, session: null });
    render(<AuthGate />);
    fireEvent.click(await screen.findByText("Sign in Bob"));
    await waitFor(() => expect(confirm).toHaveBeenCalled());
    expect(confirm.mock.calls[0]?.[0]).toMatch(/does not undo|may already/i);
    expect(screen.queryByText("Open Bob")).not.toBeInTheDocument();
    expect(await homeOSDatabase.householdCache.count()).toBe(1);
  });
  it("opens an unexpired same-member offline copy after a transport failure", async () => {
    saveSession(alice); setDataOwner(alice.user); publishAccessBoundary("ready");
    vi.mocked(getAuthStatus).mockRejectedValue(new APIError("Offline", "offline"));
    render(<AuthGate />);
    expect(await screen.findByText("Open Alice")).toBeInTheDocument();
  });

  it("does not fall back to remembered access after an explicit online rejection", async () => {
    saveSession(alice); setDataOwner(alice.user); publishAccessBoundary("ready");
    vi.mocked(getAuthStatus).mockResolvedValue({ setupRequired: false, setupAvailable: true, session: null });
    render(<AuthGate />);
    expect(await screen.findByText("Sign in test")).toBeInTheDocument();
    expect(screen.queryByText("Open Alice")).not.toBeInTheDocument();
    expect(readSavedSession()).toBeNull();
  });

  it("preserves queued work when the same member signs in again", async () => {
    await queueAliceWork();
    vi.mocked(getAuthStatus).mockResolvedValue({ setupRequired: false, setupAvailable: true, session: null });
    render(<AuthGate />);
    fireEvent.click(await screen.findByText("Sign in Alice"));
    expect(await screen.findByText("Open Alice")).toBeInTheDocument();
    expect(await homeOSDatabase.outbox.count()).toBe(1);
    expect((await homeOSDatabase.items.toArray())[0]?.name).toBe("Alice soap");
  });

  it("requires explicit discard before another account can adopt the device", async () => {
    await queueAliceWork();
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
    vi.mocked(getAuthStatus).mockResolvedValue({ setupRequired: false, setupAvailable: true, session: null });
    render(<AuthGate />);
    fireEvent.click(await screen.findByText("Sign in Bob"));
    await waitFor(() => expect(logout).toHaveBeenCalledOnce());
    expect(logout).toHaveBeenCalledWith({ expectedSessionId: bob.sessionId });
    expect(screen.queryByText("Open Bob")).not.toBeInTheDocument();
    expect(await homeOSDatabase.outbox.count()).toBe(1);
    confirm.mockReturnValue(true);
    fireEvent.click(screen.getByText("Sign in Bob"));
    expect(await screen.findByText("Open Bob")).toBeInTheDocument();
    expect(await homeOSDatabase.outbox.count()).toBe(0);
    expect(await homeOSDatabase.items.count()).toBe(0);
  });

  it("clears local household state after successful server logout", async () => {
    await queueAliceWork();
    vi.spyOn(window, "confirm").mockReturnValue(true);
    vi.mocked(getAuthStatus).mockResolvedValue({ setupRequired: false, setupAvailable: true, session: alice });
    render(<AuthGate />);
    fireEvent.click(await screen.findByText("Sign out test"));
    expect(await screen.findByText("Sign in test")).toBeInTheDocument();
    expect(logout).toHaveBeenCalledOnce();
    expect(await homeOSDatabase.outbox.count()).toBe(0);
    expect(await homeOSDatabase.items.count()).toBe(0);
    expect(readSavedSession()).toBeNull();
  });

  it("locks immediately when another tab changes the access boundary", async () => {
    vi.mocked(getAuthStatus).mockResolvedValue({ setupRequired: false, setupAvailable: true, session: alice });
    render(<AuthGate />);
    expect(await screen.findByText("Open Alice")).toBeInTheDocument();
    const value = JSON.stringify({ state: "signed-out", generation: "other-tab" });
    localStorage.setItem(ACCESS_BOUNDARY_KEY, value);
    fireEvent(window, new StorageEvent("storage", { key: ACCESS_BOUNDARY_KEY, newValue: value }));
    expect(await screen.findByText("Sign in test")).toBeInTheDocument();
    expect(readSavedSession()).toBeNull();
  });

  it("expires while disconnected without discarding the member's outbox", async () => {
    await queueAliceWork();
    vi.useFakeTimers({ toFake: ["Date"] });
    const start = new Date("2026-11-06T12:00:00.000Z");
    vi.setSystemTime(start);
    const timer = vi.spyOn(window, "setTimeout");
    const short = { ...alice, expiresAt: new Date(start.getTime() + 60_000).toISOString() };
    vi.mocked(getAuthStatus).mockResolvedValue({ setupRequired: false, setupAvailable: true, session: short });
    render(<AuthGate />);
    expect(await screen.findByText("Open Alice")).toBeInTheDocument();
    vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
    await waitFor(() => expect(timer.mock.calls.some(([, delay]) => delay === 60_000)).toBe(true));
    const scheduled = timer.mock.calls.find(([, delay]) => delay === 60_000);
    expect(scheduled).toBeDefined();
    vi.setSystemTime(new Date(start.getTime() + 60_001));
    act(() => { (scheduled![0] as () => void)(); });
    expect(await screen.findByText("Sign in test")).toBeInTheDocument();
    expect(readSavedSession()).toBeNull();
    expect(await homeOSDatabase.outbox.count()).toBe(1);
  });

  it("waits for old work before clearing and cannot accept its late write", async () => {
    setDataOwner(alice.user);
    vi.mocked(getAuthStatus).mockResolvedValue({ setupRequired: false, setupAvailable: true, session: alice });
    render(<AuthGate />);
    expect(await screen.findByText("Open Alice")).toBeInTheDocument();
    let finish!: () => void;
    const pending = runHouseholdWork(async (lease) => {
      await new Promise<void>((resolve) => { finish = resolve; });
      lease.check();
      await createLocalItem(homeOSDatabase, { name: "Stale response" });
    });
    const rejected = expect(pending).rejects.toThrow("access changed");
    await Promise.resolve();
    fireEvent.click(screen.getByText("Sign out test"));
    expect(logout).not.toHaveBeenCalled();
    finish();
    await rejected;
    expect(await screen.findByText("Sign in test")).toBeInTheDocument();
    expect(await homeOSDatabase.items.count()).toBe(0);
    expect(logout).toHaveBeenCalledOnce();
  });

  it("locks on server401 and cannot restore an old offline grant", async () => {
    vi.mocked(getAuthStatus).mockResolvedValue({ setupRequired: false, setupAvailable: true, session: alice });
    render(<AuthGate />);
    expect(await screen.findByText("Open Alice")).toBeInTheDocument();
    fireEvent(window, new Event("home-os:session-expired"));
    expect(await screen.findByText("Sign in test")).toBeInTheDocument();
    vi.mocked(getAuthStatus).mockRejectedValue(new APIError("Offline", "offline"));
    fireEvent(window, new Event("online"));
    expect(await screen.findByText(/Connect to the internet to check your sign-in/)).toBeInTheDocument();
    expect(screen.getByText("Sign in test")).toBeInTheDocument();
    expect(readSavedSession()).toBeNull();
    expect(screen.queryByText("Open Alice")).not.toBeInTheDocument();
  });

  it("keeps unsaved form state mounted during a successful same-member focus recheck", async () => {
    vi.mocked(getAuthStatus).mockResolvedValue({ setupRequired: false, setupAvailable: true, session: alice });
    render(<AuthGate />);
    expect(await screen.findByText("Open Alice")).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText("Unsaved note"), { target: { value: "Keep this draft" } });
    fireEvent(window, new Event("focus"));
    await waitFor(() => expect(getAuthStatus).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(screen.getByLabelText("Unsaved note")).toHaveValue("Keep this draft"));
  });

  it.each([false, true])("keeps the unauthenticated form mounted through return checks (setup: %s)", async (setupRequired) => {
    const status = { setupRequired, setupAvailable: true, session: null };
    vi.mocked(getAuthStatus).mockResolvedValue(status);
    render(<AuthGate />);
    await screen.findByText(setupRequired ? "Set up test" : "Sign in test");
    const email = screen.getByLabelText("Sign-in email");
    const password = screen.getByLabelText("Sign-in password");
    fireEvent.change(email, { target: { value: "draft@example.test" } });
    fireEvent.change(password, { target: { value: "draft-password" } });
    for (const [target, event] of [[window, "focus"], [document, "visibilitychange"], [window, "online"]] as const) {
      let finish!: (value: AuthStatus) => void;
      vi.mocked(getAuthStatus).mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
      fireEvent(target, new Event(event));
      expect(screen.getByLabelText("Sign-in email")).toBe(email);
      expect(password).toBeInTheDocument();
      expect(password).toHaveValue("draft-password");
      await act(async () => { finish(status); });
      expect(screen.getByLabelText("Sign-in email")).toBe(email);
      expect(email).toHaveValue("draft@example.test");
      expect(password).toHaveValue("draft-password");
    }
    expect(readSavedSession()).toBeNull();
    expect(JSON.stringify({ ...localStorage, ...sessionStorage })).not.toContain("draft-password");
  });

  it.each([new APIError("Offline", "offline"), new TypeError("Failed to fetch")])("keeps a sign-in draft after a transport failure: %s", async (error) => {
    const status = { setupRequired: false, setupAvailable: true, session: null };
    vi.mocked(getAuthStatus).mockResolvedValue(status);
    render(<AuthGate />);
    const password = await screen.findByLabelText("Sign-in password");
    fireEvent.change(password, { target: { value: "keep-this-password" } });
    vi.mocked(getAuthStatus).mockRejectedValueOnce(error);
    fireEvent(window, new Event("focus"));
    await screen.findByText(/Connect to the internet to check your sign-in/);
    expect(screen.getByLabelText("Sign-in password")).toBe(password);
    expect(password).toHaveValue("keep-this-password");
    expect(readSavedSession()).toBeNull();
    vi.mocked(getAuthStatus).mockResolvedValue(status);
    fireEvent(window, new Event("online"));
    await waitFor(() => expect(screen.queryByText(/Connect to the internet to check your sign-in/)).not.toBeInTheDocument());
    expect(password).toHaveValue("keep-this-password");
  });

  it("does not preserve the old draft after an unobserved access boundary change and transport failure", async () => {
    vi.mocked(getAuthStatus).mockResolvedValue({ setupRequired: false, setupAvailable: true, session: null });
    render(<AuthGate />);
    const password = await screen.findByLabelText("Sign-in password");
    let fail!: (error: Error) => void;
    vi.mocked(getAuthStatus).mockImplementationOnce(() => new Promise((_, reject) => { fail = reject; }));
    fireEvent(window, new Event("focus"));
    publishAccessBoundary("signed-out");
    await act(async () => { fail(new TypeError("Failed to fetch")); });
    expect(await screen.findByRole("button", { name: "Retry connection" })).toBeInTheDocument();
    expect(password).not.toBeInTheDocument();
    expect(readSavedSession()).toBeNull();
  });

  it("replaces the sign-in draft when a return check establishes access", async () => {
    vi.mocked(getAuthStatus).mockResolvedValue({ setupRequired: false, setupAvailable: true, session: null });
    render(<AuthGate />);
    const password = await screen.findByLabelText("Sign-in password");
    fireEvent.change(password, { target: { value: "draft-password" } });
    vi.mocked(getAuthStatus).mockResolvedValue({ setupRequired: false, setupAvailable: true, session: alice });
    fireEvent(window, new Event("focus"));
    expect(await screen.findByText("Open Alice")).toBeInTheDocument();
    expect(password).not.toBeInTheDocument();
  });

  it("clears an unowned legacy cache before a different member can import it", async () => {
    const item = await createLocalItem(homeOSDatabase, { name: "Previous owner inventory" });
    saveInventoryCache([item]);
    await Promise.all(homeOSDatabase.tables.map((table) => table.clear()));
    vi.mocked(getAuthStatus).mockResolvedValue({ setupRequired: false, setupAvailable: true, session: bob });
    render(<AuthGate />);
    expect(await screen.findByText("Open Bob")).toBeInTheDocument();
    expect(loadInventoryCache()).toBeNull();
  });

  it("rechecks a stale successful status response before admitting it over another member's ready grant", async () => {
    setDataOwner(alice.user);
    let finish!: (status: { setupRequired: boolean; setupAvailable: boolean; session: AuthSession }) => void;
    vi.mocked(getAuthStatus).mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    vi.mocked(getAuthStatus).mockResolvedValue({ setupRequired: false, setupAvailable: true, session: bob });
    render(<AuthGate />);
    await waitFor(() => expect(getAuthStatus).toHaveBeenCalledOnce());
    setDataOwner(bob.user);
    const bobItem = await createLocalItem(homeOSDatabase, { name: "Bob saved inventory" });
    await homeOSDatabase.outbox.clear();
    publishAccessBoundary("ready", bob.user);
    // The shared marker is visible before the corresponding storage event runs.
    finish({ setupRequired: false, setupAvailable: true, session: alice });
    expect(await screen.findByText("Open Bob")).toBeInTheDocument();
    expect((await homeOSDatabase.items.get(bobItem.id))?.name).toBe("Bob saved inventory");
    expect(getAuthStatus).toHaveBeenCalledTimes(2);
  });

  it("keeps a draft mounted when another tab establishes a fresh grant for the same member", async () => {
    vi.mocked(getAuthStatus).mockResolvedValue({ setupRequired: false, setupAvailable: true, session: alice });
    render(<AuthGate />);
    expect(await screen.findByText("Open Alice")).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText("Unsaved note"), { target: { value: "Keep this draft" } });
    const value = JSON.stringify({ state: "ready", generation: "fresh-same-member-grant", memberId: alice.user.id, householdId: alice.user.householdId });
    localStorage.setItem(ACCESS_BOUNDARY_KEY, value);
    fireEvent(window, new StorageEvent("storage", { key: ACCESS_BOUNDARY_KEY, newValue: value }));
    expect(screen.getByLabelText("Unsaved note")).toHaveValue("Keep this draft");
    await waitFor(() => expect(getAuthStatus).toHaveBeenCalledTimes(2));
    expect(screen.getByLabelText("Unsaved note")).toHaveValue("Keep this draft");
  });

  it("ignores a failed request from an earlier grant after another tab signs in", async () => {
    vi.mocked(getAuthStatus).mockResolvedValue({ setupRequired: false, setupAvailable: true, session: alice });
    render(<AuthGate />);
    expect(await screen.findByText("Open Alice")).toBeInTheDocument();
    const earlier = readAccessBoundary();
    const value = JSON.stringify({ state: "ready", generation: "fresh-same-member-grant", memberId: alice.user.id, householdId: alice.user.householdId });
    localStorage.setItem(ACCESS_BOUNDARY_KEY, value);
    fireEvent(window, new StorageEvent("storage", { key: ACCESS_BOUNDARY_KEY, newValue: value }));
    await waitFor(() => expect(getAuthStatus).toHaveBeenCalledTimes(2));
    fireEvent(window, new CustomEvent("home-os:session-expired", { detail: { memberId: alice.user.id, boundary: earlier, generation: -1 } }));
    expect(screen.getByText("Open Alice")).toBeInTheDocument();
    expect(readSavedSession()?.user.id).toBe("alice");
    expect(readAccessBoundary()).toBe(value);
  });

  it("does not notify other tabs or discard a draft when sign-out is cancelled", async () => {
    await queueAliceWork();
    vi.spyOn(window, "confirm").mockReturnValue(false);
    vi.mocked(getAuthStatus).mockResolvedValue({ setupRequired: false, setupAvailable: true, session: alice });
    render(<AuthGate />);
    expect(await screen.findByText("Open Alice")).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText("Unsaved note"), { target: { value: "Keep this draft" } });
    const boundary = readAccessBoundary();
    fireEvent.click(screen.getByText("Sign out test"));
    await waitFor(() => expect(window.confirm).toHaveBeenCalledOnce());
    expect(logout).not.toHaveBeenCalled();
    expect(readAccessBoundary()).toBe(boundary);
    expect(screen.getByLabelText("Unsaved note")).toHaveValue("Keep this draft");
    expect(await homeOSDatabase.outbox.count()).toBe(1);
  });

  it("ignores an already queued expiry callback after a fresh same-member grant was accepted", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const start = new Date("2026-11-06T12:00:00.000Z");
    vi.setSystemTime(start);
    const timer = vi.spyOn(window, "setTimeout");
    const short = { ...alice, expiresAt: new Date(start.getTime() + 60_000).toISOString() };
    vi.mocked(getAuthStatus).mockResolvedValueOnce({ setupRequired: false, setupAvailable: true, session: short });
    render(<AuthGate />);
    expect(await screen.findByText("Open Alice")).toBeInTheDocument();
    await waitFor(() => expect(timer.mock.calls.some(([, delay]) => delay === 60_000)).toBe(true));
    const queued = timer.mock.calls.find(([, delay]) => delay === 60_000);
    expect(queued).toBeDefined();
    vi.mocked(getAuthStatus).mockResolvedValue({ setupRequired: false, setupAvailable: true, session: alice });
    publishAccessBoundary("ready", alice.user);
    fireEvent(window, new StorageEvent("storage", { key: ACCESS_BOUNDARY_KEY, newValue: readAccessBoundary() }));
    await waitFor(() => expect(readSavedSession()?.expiresAt).toBe(alice.expiresAt));
    vi.setSystemTime(new Date(start.getTime() + 60_001));
    act(() => { (queued![0] as () => void)(); });
    expect(screen.getByText("Open Alice")).toBeInTheDocument();
    expect(readSavedSession()?.expiresAt).toBe(alice.expiresAt);
  });

  it("stays locked when server logout succeeds but clearing the device copy fails", async () => {
    await queueAliceWork();
    vi.spyOn(window, "confirm").mockReturnValue(true);
    vi.mocked(getAuthStatus).mockResolvedValue({ setupRequired: false, setupAvailable: true, session: alice });
    render(<AuthGate />);
    expect(await screen.findByText("Open Alice")).toBeInTheDocument();
    vi.spyOn(homeOSDatabase, "transaction").mockRejectedValueOnce(new Error("Device storage unavailable"));
    fireEvent.click(screen.getByText("Sign out test"));
    expect(await screen.findByRole("alert")).toHaveTextContent("saved device data could not be cleared");
    expect(screen.queryByText("Open Alice")).not.toBeInTheDocument();
    expect(logout).toHaveBeenCalledOnce();
    expect(readSavedSession()).toBeNull();
  });
  it("binds logout to the originally admitted public grant", async () => {
    vi.mocked(getAuthStatus).mockResolvedValue({ setupRequired: false, setupAvailable: true, session: alice });
    render(<AuthGate />);
    fireEvent.click(await screen.findByText("Sign out test"));
    await waitFor(() => expect(logout).toHaveBeenCalledWith({ expectedSessionId: alice.sessionId }));
  });

  it("preserves a second gate's newly admitted data and queued work after delayed old logout", async () => {
    vi.mocked(getAuthStatus).mockResolvedValue({ setupRequired: false, setupAvailable: true, session: alice });
    let finish!: () => void;
    vi.mocked(logout).mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    render(<AuthGate />);
    fireEvent.click(await screen.findByText("Sign out test"));
    await waitFor(() => expect(logout).toHaveBeenCalledOnce());
    vi.mocked(getAuthStatus).mockResolvedValue({ setupRequired: false, setupAvailable: true, session: bob });
    render(<AuthGate />);
    expect(await screen.findByText("Open Bob")).toBeInTheDocument();
    const item = await createLocalItem(homeOSDatabase, { name: "Bob queued rice" });
    saveInventoryCache([item]);
    const boundary = readAccessBoundary();
    await act(async () => { finish(); });
    expect(await homeOSDatabase.outbox.count()).toBe(1);
    expect((await homeOSDatabase.items.get(item.id))?.name).toBe("Bob queued rice");
    expect(loadInventoryCache()?.items[0]?.name).toBe("Bob queued rice");
    expect(readSavedSession()?.user.id).toBe("bob");
    expect(readAccessBoundary()).toBe(boundary);
  });

  it("requires validation before ending a retained legacy grant without a public id", async () => {
    const legacy = { user: alice.user, expiresAt: alice.expiresAt };
    saveSession(legacy); setDataOwner(alice.user); publishAccessBoundary("ready", alice.user);
    vi.mocked(getAuthStatus).mockRejectedValue(new APIError("Offline", "offline"));
    render(<AuthGate />);
    fireEvent.click(await screen.findByText("Sign out test"));
    await act(async () => { await Promise.resolve(); });
    expect(logout).not.toHaveBeenCalled();
    expect(readSavedSession()?.user.id).toBe("alice");
  });

  it("does not restore remembered access after an explicit changed-session logout rejection", async () => {
    vi.mocked(getAuthStatus).mockResolvedValue({ setupRequired: false, setupAvailable: true, session: alice });
    vi.mocked(logout).mockRejectedValueOnce(new APIError("Session changed", "session_changed"));
    render(<AuthGate />);
    expect(await screen.findByText("Open Alice")).toBeInTheDocument();
    await queueAliceWork();
    vi.spyOn(window, "confirm").mockReturnValue(true);
    fireEvent.click(screen.getByText("Sign out test"));
    expect(await screen.findByText("Sign in test")).toBeInTheDocument();
    expect(readSavedSession()).toBeNull();
    expect(await homeOSDatabase.outbox.count()).toBe(1);
  });

  it("rechecks the boundary inside a clearing transaction waiting for its database lock", async () => {
    vi.mocked(getAuthStatus).mockResolvedValue({ setupRequired: false, setupAvailable: true, session: alice });
    let finishLogout!: () => void;
    vi.mocked(logout).mockImplementationOnce(() => new Promise(resolve => { finishLogout = resolve; }));
    render(<AuthGate />);
    fireEvent.click(await screen.findByText("Sign out test"));
    await waitFor(() => expect(logout).toHaveBeenCalledOnce());
    const item = await createLocalItem(homeOSDatabase, { name: "New grant queued item" });
    saveInventoryCache([item]);
    let release!: () => void;
    const transaction = vi.spyOn(homeOSDatabase, "transaction");
    const held = homeOSDatabase.transaction("rw", homeOSDatabase.tables, async () => {
      await Dexie.waitFor(new Promise<void>(resolve => { release = resolve; }));
    });
    try {
      await waitFor(() => expect(release).toBeTypeOf("function"));
      act(() => finishLogout());
      await waitFor(() => expect(transaction).toHaveBeenCalledTimes(2));
      // The clearing call has been queued, but has not acquired its table locks.
      setDataOwner(bob.user); saveSession(bob); publishAccessBoundary("ready", bob.user);
      const boundary = readAccessBoundary();
      await act(async () => { release(); await held; });
      await waitFor(() => expect(transaction).toHaveBeenCalledTimes(2));
      expect((await homeOSDatabase.items.get(item.id))?.name).toBe("New grant queued item");
      expect(await homeOSDatabase.outbox.count()).toBe(1);
      expect(loadInventoryCache()?.items[0]?.id).toBe(item.id);
      expect(readSavedSession()?.user.id).toBe("bob");
      expect(readAccessBoundary()).toBe(boundary);
    } finally { release?.(); await held; }
  });

  it("admits a storage-event replacement while an older logout waits and preserves its new queue", async () => {
    vi.mocked(getAuthStatus).mockResolvedValue({ setupRequired: false, setupAvailable: true, session: alice });
    let finish!: () => void;
    vi.mocked(logout).mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    render(<AuthGate />);
    fireEvent.click(await screen.findByText("Sign out test"));
    await waitFor(() => expect(logout).toHaveBeenCalledOnce());
    vi.mocked(getAuthStatus).mockResolvedValue({ setupRequired: false, setupAvailable: true, session: bob });
    publishAccessBoundary("ready", bob.user);
    fireEvent(window, new StorageEvent("storage", { key: ACCESS_BOUNDARY_KEY, newValue: readAccessBoundary() }));
    expect(await screen.findByText("Open Bob")).toBeInTheDocument();
    const item = await createLocalItem(homeOSDatabase, { name: "Bob new work" });
    const boundary = readAccessBoundary();
    await act(async () => finish());
    expect(screen.getByText("Open Bob")).toBeInTheDocument();
    expect(await homeOSDatabase.outbox.count()).toBe(1);
    expect(await homeOSDatabase.items.get(item.id)).toBeDefined();
    expect(readAccessBoundary()).toBe(boundary);
  });

  it("resumes household work after a same-member grant supersedes an older sign-out", async () => {
    const replacement = { ...alice, sessionId: "c".repeat(32) };
    vi.mocked(getAuthStatus).mockResolvedValue({ setupRequired: false, setupAvailable: true, session: alice });
    let finish!: () => void;
    vi.mocked(logout).mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    render(<AuthGate />);
    expect(await screen.findByText("Open Alice")).toBeInTheDocument();
    await queueAliceWork();
    const original = (await homeOSDatabase.outbox.toArray())[0];
    const originalItem = (await homeOSDatabase.items.toArray())[0];
    saveInventoryCache([originalItem]);
    vi.spyOn(window, "confirm").mockReturnValue(true);
    fireEvent.click(screen.getByText("Sign out test"));
    await waitFor(() => expect(logout).toHaveBeenCalledOnce());
    vi.mocked(getAuthStatus).mockResolvedValue({ setupRequired: false, setupAvailable: true, session: replacement });
    saveSession(replacement);
    publishAccessBoundary("ready", alice.user);
    const boundary = readAccessBoundary();
    fireEvent(window, new StorageEvent("storage", { key: ACCESS_BOUNDARY_KEY, newValue: boundary }));
    try {
      await waitFor(() => expect(getAuthStatus).toHaveBeenCalledTimes(2));
      await waitFor(() => expect(readSavedSession()?.sessionId).toBe(replacement.sessionId));
      expect(await screen.findByText("Open Alice")).toBeInTheDocument();
      await expect(runHouseholdWork(async lease => { lease.check(); return "new grant work"; })).resolves.toBe("new grant work");
    } finally {
      await act(async () => finish());
    }
    expect(readSavedSession()?.sessionId).toBe(replacement.sessionId);
    expect(readAccessBoundary()).toBe(boundary);
    expect((await homeOSDatabase.outbox.toArray())[0]?.operationId).toBe(original.operationId);
    expect((await homeOSDatabase.items.get(originalItem.id))?.name).toBe("Alice soap");
    expect(loadInventoryCache()?.items[0]?.id).toBe(originalItem.id);
  });

  it("preserves a captured null boundary when another tab publishes between comparison and admission", async () => {
    const item = await createLocalItem(homeOSDatabase, { name: "Bob established inventory" });
    await homeOSDatabase.outbox.clear();
    saveInventoryCache([item]);
    vi.mocked(getAuthStatus).mockResolvedValue({ setupRequired: false, setupAvailable: true, session: alice });
    const originalGetItem = Storage.prototype.getItem;
    let boundaryReads = 0;
    let replacementBoundary: string | null = null;
    let switched = false;
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(function (this: Storage, key: string) {
      const observed = originalGetItem.call(this, key);
      if (this === localStorage && key === ACCESS_BOUNDARY_KEY && !switched && ++boundaryReads === 3) {
        // verifyAccess observed null before its status request and now compares it.
        // Publish the other tab's admission after this read's value was captured.
        switched = true;
        setDataOwner(bob.user); saveSession(bob); publishAccessBoundary("ready", bob.user);
        replacementBoundary = originalGetItem.call(localStorage, ACCESS_BOUNDARY_KEY);
      }
      return observed;
    });
    render(<AuthGate />);
    await waitFor(() => expect(switched).toBe(true));
    await waitFor(() => expect(screen.queryByText("Checking your sign-in…")).not.toBeInTheDocument());
    expect(screen.queryByText("Open Alice")).not.toBeInTheDocument();
    expect((await homeOSDatabase.items.get(item.id))?.name).toBe("Bob established inventory");
    expect(loadInventoryCache()?.items[0]?.id).toBe(item.id);
    expect(readSavedSession()?.user.id).toBe("bob");
    expect(readAccessBoundary()).toBe(replacementBoundary);
  });

});
