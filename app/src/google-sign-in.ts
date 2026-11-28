import { OAuth2Client } from "google-auth-library";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import type { GoogleIdentity } from "./accounts.js";
import { ArenaError } from "./room-state.js";

export type LoginAttempt = { state: string; verifier: string; nonce: string; expires: number };
export interface LoginProvider {
  authorize(attempt: LoginAttempt): string;
  exchange(code: string, attempt: LoginAttempt): Promise<GoogleIdentity>;
}

export function googleSignIn(origin: string): LoginProvider | undefined {
  const idFilename = process.env.ARENA_GOOGLE_CLIENT_ID_FILE;
  const clientId = idFilename ? readFileSync(idFilename, "utf8").trim() : process.env.ARENA_GOOGLE_CLIENT_ID;
  const filename = process.env.ARENA_GOOGLE_CLIENT_SECRET_FILE;
  if (!clientId && !filename) return undefined;
  if (!clientId || !filename || !origin.startsWith("https://")) throw new Error("Google sign-in requires a client ID, secret file, and HTTPS public URL.");
  const clientSecret = readFileSync(filename, "utf8").trim();
  if (!clientSecret) throw new Error("The Google client secret file is empty.");
  const redirectUri = new URL("/v1/auth/google/callback", origin).toString();
  const oauth = new OAuth2Client({ clientId, transporterOptions: { timeout: 5000, retry: false,
    fetchImplementation: (...args) => fetch(...args) } });

  return {
    authorize(attempt) {
      const url = new URL("https://accounts.google.com/o/oauth2/v2/auth");
      url.search = new URLSearchParams({ response_type: "code", client_id: clientId, redirect_uri: redirectUri,
        scope: "openid email", state: attempt.state, nonce: attempt.nonce, code_challenge_method: "S256",
        code_challenge: createHash("sha256").update(attempt.verifier).digest("base64url") }).toString();
      return url.toString();
    },
    async exchange(code, attempt) {
      const response = await fetch("https://oauth2.googleapis.com/token", { method: "POST", redirect: "error",
        signal: AbortSignal.timeout(5000), body: new URLSearchParams({ code, client_id: clientId, client_secret: clientSecret,
          redirect_uri: redirectUri, grant_type: "authorization_code", code_verifier: attempt.verifier }) });
      if (!response.ok) {
        if (response.status === 429 || response.status >= 500) throw new ArenaError(503, "Google sign-in is temporarily unavailable.");
        throw new ArenaError(401, "Google sign-in was rejected. Start again.");
      }
      const { id_token } = await response.json() as { id_token?: unknown };
      if (typeof id_token !== "string") throw new ArenaError(401, "Google sign-in was rejected. Start again.");
      const ticket = await oauth.verifyIdToken({ idToken: id_token, audience: clientId }).catch(() => null);
      const identity = ticket?.getPayload();
      if (!identity || typeof identity.sub !== "string" || !identity.sub || identity.sub.length > 255 ||
          typeof identity.email !== "string" || !identity.email || identity.email.length > 254 ||
          identity.email_verified !== true || identity.nonce !== attempt.nonce) {
        throw new ArenaError(401, "Google sign-in was rejected. Start again.");
      }
      return { subject: identity.sub, email: identity.email };
    },
  };
}
