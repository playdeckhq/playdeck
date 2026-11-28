/**
 * Passkeys in the browser: what the API sends as JSON turned into what the device takes, and what the device makes
 * turned back into JSON. Binary parts are base64url both ways, as WebAuthn's own JSON forms have them. Done by hand
 * and not with PublicKeyCredential.parseCreationOptionsFromJSON, which older Safari and Firefox releases do not have.
 */

function fromBase64url(text: string): ArrayBuffer {
  const padded = text.replace(/-/g, "+").replace(/_/g, "/").padEnd(Math.ceil(text.length / 4) * 4, "=");
  const binary = atob(padded);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return bytes.buffer;
}

function toBase64url(buffer: ArrayBuffer): string {
  let binary = "";
  for (const byte of new Uint8Array(buffer)) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

interface CredentialRefJSON {
  id: string;
  type: "public-key";
  transports?: AuthenticatorTransport[];
}

export interface CreationOptionsJSON {
  rp: PublicKeyCredentialRpEntity;
  user: { id: string; name: string; displayName: string };
  challenge: string;
  pubKeyCredParams: PublicKeyCredentialParameters[];
  timeout?: number;
  excludeCredentials?: CredentialRefJSON[];
  authenticatorSelection?: AuthenticatorSelectionCriteria;
  attestation?: AttestationConveyancePreference;
}

export interface RequestOptionsJSON {
  challenge: string;
  timeout?: number;
  rpId?: string;
  allowCredentials?: CredentialRefJSON[];
  userVerification?: UserVerificationRequirement;
}

const refOf = (ref: CredentialRefJSON): PublicKeyCredentialDescriptor => ({
  id: fromBase64url(ref.id),
  type: ref.type,
  ...(ref.transports ? { transports: ref.transports } : {}),
});

export function passkeysSupported(): boolean {
  return typeof window !== "undefined" && typeof window.PublicKeyCredential === "function" && !!navigator.credentials;
}

function asPublicKeyCredential(credential: Credential | null): PublicKeyCredential {
  if (!(credential instanceof PublicKeyCredential)) throw new Error("No passkey was used. Try again.");
  return credential;
}

export const creationOptions = (options: CreationOptionsJSON): PublicKeyCredentialCreationOptions => ({
  ...options,
  challenge: fromBase64url(options.challenge),
  user: { ...options.user, id: fromBase64url(options.user.id) },
  excludeCredentials: (options.excludeCredentials ?? []).map(refOf),
});

export const requestOptions = (options: RequestOptionsJSON): PublicKeyCredentialRequestOptions => ({
  ...options,
  challenge: fromBase64url(options.challenge),
  allowCredentials: (options.allowCredentials ?? []).map(refOf),
});

/** A passkey just made, as the API reads it. */
export function attestationJSON(credential: Credential | null) {
  const created = asPublicKeyCredential(credential);
  const response = created.response;
  if (!(response instanceof AuthenticatorAttestationResponse)) throw new Error("The device did not make a passkey.");
  return {
    id: created.id,
    rawId: toBase64url(created.rawId),
    type: created.type,
    response: {
      clientDataJSON: toBase64url(response.clientDataJSON),
      attestationObject: toBase64url(response.attestationObject),
      transports: typeof response.getTransports === "function" ? response.getTransports() : [],
    },
    clientExtensionResults: created.getClientExtensionResults(),
  };
}

/** A passkey's answer, as the API reads it. */
export function assertionJSON(credential: Credential | null) {
  const asserted = asPublicKeyCredential(credential);
  const response = asserted.response;
  if (!(response instanceof AuthenticatorAssertionResponse)) throw new Error("The device did not sign with a passkey.");
  return {
    id: asserted.id,
    rawId: toBase64url(asserted.rawId),
    type: asserted.type,
    response: {
      clientDataJSON: toBase64url(response.clientDataJSON),
      authenticatorData: toBase64url(response.authenticatorData),
      signature: toBase64url(response.signature),
      ...(response.userHandle ? { userHandle: toBase64url(response.userHandle) } : {}),
    },
    clientExtensionResults: asserted.getClientExtensionResults(),
  };
}
