/**
 * Pure helper utilities for the vault feature.
 * All functions are stateless and side-effect free.
 */

import { fromBase64, randomBytes, toBase64, utf8ToBytes } from "./crypto";
import type { VaultItemResponse } from "./types/vault-api.types";
import {
  DEFAULT_PERSONAL_VAULT_ID,
  DEFAULT_SECRET,
  type BankSecret,
  type CardSecret,
  type VaultMetadata,
  type VaultSecret,
  type VaultSecretKind,
  type VaultType,
} from "./types/vault.types";

// ── Constants ────────────────────────────────────────────────────────────────

export const KEK_VERIFIER_KIND = "kek-verifier";
export const KEK_VERIFIER_TOKEN = "pmv2-kek-verifier-v1";
export const KEK_VERIFIER_TOKEN_BYTES = utf8ToBytes(KEK_VERIFIER_TOKEN);
export const MASTER_KEY_SALT_LENGTH = 16;
export const LEGACY_SALT_STORAGE_PREFIX = "pmv2:vault-salt:";

// ── Type guards / normalizers ────────────────────────────────────────────────

export function asObject(input: unknown): Record<string, unknown> | null {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    return null;
  }
  return input as Record<string, unknown>;
}

export function normalizeSecret(input: unknown): VaultSecret {
  const value = asObject(input);
  if (!value) return DEFAULT_SECRET;

  const kind = typeof value.kind === "string" ? (value.kind as VaultSecretKind) : "login";
  const title = typeof value.title === "string" ? value.title : "";
  const notes = typeof value.notes === "string" ? value.notes : "";
  const tags = Array.isArray(value.tags) ? (value.tags as string[]) : [];

  const base = { title, notes, tags };

  switch (kind) {
    case "card":
      return {
        ...base,
        kind: "card",
        cardholderName: typeof value.cardholderName === "string" ? value.cardholderName : "",
        cardNumber: typeof value.cardNumber === "string" ? value.cardNumber : "",
        expiryDate: typeof value.expiryDate === "string" ? value.expiryDate : "",
        cardType: (typeof value.cardType === "string" ? value.cardType : "other") as CardSecret["cardType"],
      };
    case "bank":
      return {
        ...base,
        kind: "bank",
        bankName: typeof value.bankName === "string" ? value.bankName : "",
        accountNumber: typeof value.accountNumber === "string" ? value.accountNumber : "",
        ifscCode: typeof value.ifscCode === "string" ? value.ifscCode : "",
        accountType: (typeof value.accountType === "string" ? value.accountType : "other") as BankSecret["accountType"],
      };
    case "note":
      return {
        ...base,
        kind: "note",
      };
    case "login":
    default:
      return {
        ...base,
        kind: "login",
        username: typeof value.username === "string" ? value.username : "",
        password: typeof value.password === "string" ? value.password : "",
        url: typeof value.url === "string" ? value.url : "",
      };
  }
}

export function normalizeVaultType(input: unknown): VaultType {
  return input === "shared" ? "shared" : "personal";
}

export function parseVaultMetadata(metadata: unknown): VaultMetadata {
  let value = metadata;

  // If metadata is a Base64 string (due to Go's []byte encoding in JSON), decode it
  if (typeof metadata === "string" && metadata.length > 0) {
    try {
      const decoded = fromBase64(metadata);
      const text = new TextDecoder().decode(decoded);
      value = JSON.parse(text);
    } catch {
      // Not valid Base64 or JSON, keep as-is
    }
  }

  const obj = asObject(value);
  if (!obj) return {};
  return {
    kind: typeof obj.kind === "string" ? obj.kind : undefined,
    vault_id: typeof obj.vault_id === "string" ? obj.vault_id : undefined,
    vault_name: typeof obj.vault_name === "string" ? obj.vault_name : undefined,
    vault_type: normalizeVaultType(obj.vault_type),
    salt: typeof obj.salt === "string" ? obj.salt : undefined,
  };
}

export function getVaultReference(metadata: unknown): VaultReference {
  const parsed = parseVaultMetadata(metadata);
  return {
    vaultId: parsed.vault_id ?? DEFAULT_PERSONAL_VAULT_ID,
    vaultName: parsed.vault_name ?? "Personal Vault",
    vaultType: parsed.vault_type ?? "personal",
  };
}

// ── Encrypted vault reference ───────────────────────────────────────────────
//
// Which vault an item belongs to (id, name, type) used to live in the
// plaintext `metadata` column, leaking vault names and item kinds to the
// server. It now travels inside the encrypted payload under VAULT_REF_FIELD,
// and new items send only ENCRYPTED_METADATA as metadata. Items written before
// this change still carry the reference in plaintext metadata; it is used as a
// fallback until the item is next saved.

export const VAULT_REF_FIELD = "_vault";
export const ENCRYPTED_METADATA = { v: 2 } as const;

export interface VaultReference {
  vaultId: string;
  vaultName: string;
  vaultType: VaultType;
}

/** Serialize a secret together with its vault reference, ready to encrypt. */
export function serializeSecretWithVault(secret: object, ref: VaultReference): string {
  return JSON.stringify({
    ...secret,
    [VAULT_REF_FIELD]: { id: ref.vaultId, name: ref.vaultName, type: ref.vaultType },
  });
}

/**
 * Resolve an item's vault reference: the encrypted one inside the decrypted
 * payload wins; otherwise fall back to legacy plaintext metadata.
 */
export function resolveVaultReference(decrypted: unknown, metadata: unknown): VaultReference {
  const ref = asObject(asObject(decrypted)?.[VAULT_REF_FIELD]);
  if (ref && typeof ref.id === "string" && ref.id.length > 0) {
    return {
      vaultId: ref.id,
      vaultName: typeof ref.name === "string" && ref.name ? ref.name : "Vault",
      vaultType: normalizeVaultType(ref.type),
    };
  }
  return getVaultReference(metadata);
}

/** True when an item still stores its vault reference in plaintext metadata. */
export function hasLegacyPlaintextMetadata(metadata: unknown): boolean {
  const parsed = parseVaultMetadata(metadata);
  return parsed.kind !== KEK_VERIFIER_KIND && (parsed.vault_id !== undefined || parsed.vault_name !== undefined);
}

export function getVerifierSalt(item: VaultItemResponse): Uint8Array | null {
  const metadata = parseVaultMetadata(item.metadata);
  if (metadata.kind !== KEK_VERIFIER_KIND || !metadata.salt) return null;
  try {
    const decoded = fromBase64(metadata.salt);
    return decoded.length >= 16 ? decoded : null;
  } catch {
    return null;
  }
}

export function isVerifierItem(item: VaultItemResponse): boolean {
  return parseVaultMetadata(item.metadata).kind === KEK_VERIFIER_KIND;
}

// ── ID / member helpers ──────────────────────────────────────────────────────

export function buildVaultId(name: string): string {
  const slug = name
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 24);
  const entropy = toBase64(randomBytes(6))
    .replace(/[^a-zA-Z0-9]/g, "")
    .slice(0, 8)
    .toLowerCase();
  return `vault-${slug || "new"}-${entropy}`;
}

export function normalizeMemberList(raw: string): string[] {
  return raw
    .split(",")
    .map((e) => e.trim())
    .filter((e) => e.length > 0)
    .slice(0, 8);
}

// ── Crypto helpers ───────────────────────────────────────────────────────────

export function constantTimeEquals(left: Uint8Array, right: Uint8Array): boolean {
  if (left.length !== right.length) return false;
  let diff = 0;
  for (let i = 0; i < left.length; i += 1) {
    diff |= left[i] ^ right[i];
  }
  return diff === 0;
}

export function wipeKeyMaterial(key: Uint8Array | null | undefined): void {
  if (key) key.fill(0);
}
