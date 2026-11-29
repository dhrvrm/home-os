"use client";

import { useState, type FormEvent } from "react";
import { readHouseholdLocation } from "@/lib/navigation";
import { House } from "@phosphor-icons/react";
import { login, setupOwner, type AuthSession } from "@/lib/auth";
import { errorMessage, PasswordField } from "./auth-fields";
import "./auth.css";

interface AuthScreenProps {
  setupRequired: boolean;
  setupAvailable: boolean;
  message?: string;
  onAuthenticated: (session: AuthSession) => Promise<void> | void;
}

export function AuthScreen({ setupRequired, setupAvailable, message, onAuthenticated }: AuthScreenProps) {
  const connecting = typeof window !== "undefined" && !!readHouseholdLocation(window.location.search).connect;
  const [signInInstead, setSignInInstead] = useState(false);
  const settingUp = setupRequired && !signInInstead;
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (pending) return;
    const values = new FormData(event.currentTarget);
    const password = String(values.get("password") ?? "");
    if (settingUp && password !== values.get("confirmPassword")) {
      setError("Passwords do not match.");
      return;
    }
    setPending(true);
    setError(null);
    try {
      const credentials = { email: String(values.get("email") ?? "").trim(), password };
      const session = settingUp
        ? await setupOwner({ ...credentials, name: String(values.get("name") ?? "").trim(), setupToken: String(values.get("setupToken") ?? "") })
        : await login(credentials);
      await onAuthenticated(session);
    } catch (failure) {
      setError(errorMessage(failure, "Home OS could not sign you in. Try again."));
    } finally {
      setPending(false);
    }
  }

  return (
    <main className="auth-page">
      <section className="auth-card" aria-labelledby="auth-title">
        <div className="auth-brand"><span className="brand__mark"><House size={19} weight="fill" aria-hidden="true" /></span><strong>Home OS</strong></div>
        <header className="auth-intro">
          <p className="auth-eyebrow">Your shared home</p>
          <h1 id="auth-title">{settingUp ? "A place for everyone at home." : "Welcome home."}</h1>
          <p>{settingUp ? "Create the first owner account, then add the people you live with." : "Sign in to your household’s inventory and shared plans."}</p>
        </header>
        {connecting && <p className="auth-notice">Sign in to review the assistant connection. Signing in does not approve access.</p>}
        {message && <p className="auth-notice" role="status">{message}</p>}
        {settingUp && !setupAvailable
          ? <p className="auth-notice" role="status">Home setup is not ready yet. Ask the person setting up Home OS to enable account setup, then reload this page.</p>
          : <form className="auth-form" onSubmit={submit} aria-busy={pending}>
            {settingUp && <label className="field auth-field"><span>Your name</span><input name="name" autoComplete="name" required maxLength={80} disabled={pending} /></label>}
            <label className="field auth-field"><span>Email</span><input name="email" type="email" inputMode="email" autoComplete="username" autoCapitalize="none" spellCheck={false} required maxLength={254} disabled={pending} /></label>
            <PasswordField label="Password" name="password" autoComplete={settingUp ? "new-password" : "current-password"} disabled={pending} help={settingUp ? "Use 8–128 characters. No special characters required." : undefined} />
            {settingUp && <>
              <PasswordField label="Confirm password" name="confirmPassword" autoComplete="new-password" disabled={pending} />
              <div className="field auth-field"><label htmlFor="home-setup-code">Home setup code</label><input id="home-setup-code" name="setupToken" type="password" autoComplete="off" required maxLength={256} disabled={pending} aria-describedby="setup-code-help" /><small className="auth-help" id="setup-code-help">The private setup code from the person setting up this home. Used only for the first owner.</small></div>
            </>}
            <p className="auth-help">Stay signed in until you sign out or access is revoked. Clearing browser storage or device policy may require signing in again. Sign out on shared devices.</p>
            {error && <p className="form-error" role="alert">{error}</p>}
            <button type="submit" className="button button--primary auth-submit" disabled={pending}>{pending ? (settingUp ? "Setting up…" : "Signing in…") : (settingUp ? "Set up your home" : "Sign in")}</button>
            {!settingUp && <p className="auth-help">Need an account or a new password? Ask a household owner.</p>}
          </form>}
        {setupRequired && <button className="button button--quiet" style={{ width: "100%", marginTop: 16 }} type="button" disabled={pending} onClick={() => { setSignInInstead((current) => !current); setError(null); }}>{settingUp ? "Sign in instead" : "Back to home setup"}</button>}
        <footer className="auth-footer">Your browser can save your password. Home OS remembers your sign-in without storing your password on this device.</footer>
      </section>
    </main>
  );
}
