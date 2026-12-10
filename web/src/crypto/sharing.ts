/**
 * X25519-based key exchange utilities for secure vault item sharing.
 *
 * Flow:
 * 1. Each user generates an X25519 key pair; the private key is encrypted by their KEK.
 * 2. To share, sender does ECDH(senderPrivate, recipientPublic) → shared secret.
 * 3. HKDF-SHA256(shared secret, salt = senderPub || recipientPub) → wrap key,
 *    used as an XChaCha20-Poly1305 key to wrap the item DEK.
 * 4. Recipient does ECDH(recipientPrivate, senderPublic) → same shared secret →
 *    same wrap key → unwrap DEK.
 */

import type { XChaCha20Poly1305Aead } from "./index";
import { hkdf } from "@noble/hashes/hkdf";
import { sha256 } from "@noble/hashes/sha256";
import { randomBytes } from "./index";

export interface X25519KeyPair {
  publicKey: Uint8Array;
  privateKey: Uint8Array;
}

export interface EncryptedKeyPair {
  publicKey: Uint8Array;
  encryptedPrivateKey: Uint8Array;
  nonce: Uint8Array;
}

// v1 used the raw X25519 output directly as the AEAD key. v2 runs it through
// HKDF-SHA256, binding both public keys, before use. v1 is kept only so shares
// created before v2 can still be opened.
const SHARE_DEK_WRAP_AAD_V1 = "pmv2:share-dek-wrap:v1";
const SHARE_DEK_WRAP_AAD_V2 = "pmv2:share-dek-wrap:v2";
const SHARE_KDF_INFO_V2 = "pmv2:share-wrap-key:v2";

/**
 * Derive the v2 share-wrapping key from an X25519 shared secret.
 * Salt = senderPublic || recipientPublic, so the key is bound to the exact
 * direction and pair of identities, not just the raw ECDH output.
 */
function deriveShareWrapKey(
  sharedSecret: Uint8Array,
  senderPublicKey: Uint8Array,
  recipientPublicKey: Uint8Array,
): Uint8Array {
  const salt = new Uint8Array(senderPublicKey.length + recipientPublicKey.length);
  salt.set(senderPublicKey, 0);
  salt.set(recipientPublicKey, senderPublicKey.length);
  return hkdf(sha256, sharedSecret, salt, new TextEncoder().encode(SHARE_KDF_INFO_V2), 32);
}

/**
 * Generate an X25519 key pair using @stablelib/x25519.
 */
export async function generateX25519KeyPair(): Promise<X25519KeyPair> {
  const mod = await import("@stablelib/x25519");
  const kp = mod.generateKeyPair();
  return {
    publicKey: new Uint8Array(kp.publicKey),
    privateKey: new Uint8Array(kp.secretKey),
  };
}

/**
 * Encrypt the private key with the user's KEK (symmetric AEAD).
 */
export function encryptPrivateKey(
  privateKey: Uint8Array,
  kek: Uint8Array,
  aead: XChaCha20Poly1305Aead,
): EncryptedKeyPair & { publicKey: never } & { nonce: Uint8Array; encryptedPrivateKey: Uint8Array } {
  const nonce = randomBytes(aead.nonceLength);
  const encryptedPrivateKey = aead.encrypt({
    key: kek,
    nonce,
    plaintext: privateKey,
    associatedData: new TextEncoder().encode("pmv2:private-key-wrap:v1"),
  });
  return { nonce, encryptedPrivateKey } as any;
}

/**
 * Decrypt the private key with the user's KEK.
 */
export function decryptPrivateKey(
  encryptedPrivateKey: Uint8Array,
  nonce: Uint8Array,
  kek: Uint8Array,
  aead: XChaCha20Poly1305Aead,
): Uint8Array {
  return aead.decrypt({
    key: kek,
    nonce,
    ciphertext: encryptedPrivateKey,
    associatedData: new TextEncoder().encode("pmv2:private-key-wrap:v1"),
  });
}

/**
 * Compute an X25519 shared secret, derive a wrap key with HKDF, and wrap a DEK
 * for the recipient.
 */
export async function wrapDekForRecipient(input: {
  dek: Uint8Array;
  recipientPublicKey: Uint8Array;
  senderPrivateKey: Uint8Array;
  aead: XChaCha20Poly1305Aead;
}): Promise<{ wrappedDek: Uint8Array; wrapNonce: Uint8Array }> {
  const mod = await import("@stablelib/x25519");
  const sharedSecret = mod.sharedKey(input.senderPrivateKey, input.recipientPublicKey);
  const senderPublicKey = mod.scalarMultBase(input.senderPrivateKey);
  const wrapKey = deriveShareWrapKey(sharedSecret, senderPublicKey, input.recipientPublicKey);
  sharedSecret.fill(0);

  try {
    const wrapNonce = randomBytes(input.aead.nonceLength);
    const wrappedDek = input.aead.encrypt({
      key: wrapKey,
      nonce: wrapNonce,
      plaintext: input.dek,
      associatedData: new TextEncoder().encode(SHARE_DEK_WRAP_AAD_V2),
    });
    return { wrappedDek, wrapNonce };
  } finally {
    wrapKey.fill(0);
  }
}

/**
 * Unwrap a DEK from a share. Tries the v2 (HKDF) scheme first and falls back
 * to the legacy v1 scheme for shares created before v2. The AEAD tag and the
 * distinct associated data make the two unambiguous.
 */
export async function unwrapDekFromShare(input: {
  wrappedDek: Uint8Array;
  wrapNonce: Uint8Array;
  senderPublicKey: Uint8Array;
  recipientPrivateKey: Uint8Array;
  aead: XChaCha20Poly1305Aead;
}): Promise<Uint8Array> {
  const mod = await import("@stablelib/x25519");
  const sharedSecret = mod.sharedKey(input.recipientPrivateKey, input.senderPublicKey);
  const recipientPublicKey = mod.scalarMultBase(input.recipientPrivateKey);
  const wrapKey = deriveShareWrapKey(sharedSecret, input.senderPublicKey, recipientPublicKey);

  try {
    return input.aead.decrypt({
      key: wrapKey,
      nonce: input.wrapNonce,
      ciphertext: input.wrappedDek,
      associatedData: new TextEncoder().encode(SHARE_DEK_WRAP_AAD_V2),
    });
  } catch {
    return input.aead.decrypt({
      key: sharedSecret,
      nonce: input.wrapNonce,
      ciphertext: input.wrappedDek,
      associatedData: new TextEncoder().encode(SHARE_DEK_WRAP_AAD_V1),
    });
  } finally {
    wrapKey.fill(0);
    sharedSecret.fill(0);
  }
}
