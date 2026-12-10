import { argon2id } from "@noble/hashes/argon2";
import { XChaCha20Poly1305 } from "@stablelib/xchacha20poly1305";

import { sharedKey } from "@stablelib/x25519";

import * as core from "../src/crypto/index.ts";
import * as sharing from "../src/crypto/sharing.ts";

async function main() {
  const kdf = {
    async deriveKey(input) {
      return new Uint8Array(
        argon2id(input.password, input.salt, {
          t: input.params.iterations,
          m: input.params.memoryKiB,
          p: input.params.parallelism,
          dkLen: input.params.outputLength,
        }),
      );
    },
  };

  const aead = {
    keyLength: 32,
    nonceLength: 24,
    encrypt(input) {
      return new XChaCha20Poly1305(input.key).seal(
        input.nonce,
        input.plaintext,
        input.associatedData ?? new Uint8Array(),
      );
    },
    decrypt(input) {
      const out = new XChaCha20Poly1305(input.key).open(
        input.nonce,
        input.ciphertext,
        input.associatedData ?? new Uint8Array(),
      );
      if (!out) {
        throw new Error("ciphertext authentication failed");
      }
      return out;
    },
  };

  const mk = await core.deriveMasterKey({
    password: "correct horse battery staple",
    kdf,
  });
  const aad = core.utf8ToBytes("item:test");
  const payload = core.encryptVaultItem({
    plaintext: JSON.stringify({
      site: "example.com",
      username: "alice@example.com",
      password: "S3cure!Pass#123",
    }),
    kek: mk.key,
    aead,
    associatedData: aad,
  });

  const plaintext = core.decryptVaultItem({
    payload,
    kek: mk.key,
    aead,
    associatedData: aad,
  });
  if (!plaintext.includes("example.com")) {
    throw new Error("crypto roundtrip failed");
  }

  const tampered = {
    ...payload,
    ciphertext: payload.ciphertext.slice(0, -2) + "AA",
  };
  let tamperRejected = false;
  try {
    core.decryptVaultItem({
      payload: tampered,
      kek: mk.key,
      aead,
      associatedData: aad,
    });
  } catch {
    tamperRejected = true;
  }
  if (!tamperRejected) {
    throw new Error("tampered ciphertext should be rejected");
  }

  let invalidBase64Rejected = false;
  try {
    core.fromBase64("%%%");
  } catch {
    invalidBase64Rejected = true;
  }
  if (!invalidBase64Rejected) {
    throw new Error("invalid base64 should be rejected");
  }

  // ── Sharing: v2 (HKDF) roundtrip ────────────────────────────────────────
  const alice = await sharing.generateX25519KeyPair();
  const bob = await sharing.generateX25519KeyPair();
  const mallory = await sharing.generateX25519KeyPair();
  const dek = core.randomBytes(32);

  const share = await sharing.wrapDekForRecipient({
    dek,
    recipientPublicKey: bob.publicKey,
    senderPrivateKey: alice.privateKey,
    aead,
  });
  const unwrapped = await sharing.unwrapDekFromShare({
    ...share,
    senderPublicKey: alice.publicKey,
    recipientPrivateKey: bob.privateKey,
    aead,
  });
  if (Buffer.compare(unwrapped, dek) !== 0) {
    throw new Error("share v2 roundtrip failed");
  }

  // The raw ECDH secret must no longer open a v2 share.
  const raw = sharedKey(bob.privateKey, alice.publicKey);
  let rawRejected = false;
  try {
    aead.decrypt({
      key: raw,
      nonce: share.wrapNonce,
      ciphertext: share.wrappedDek,
      associatedData: core.utf8ToBytes("pmv2:share-dek-wrap:v2"),
    });
  } catch {
    rawRejected = true;
  }
  if (!rawRejected) throw new Error("v2 share must not be keyed by raw ECDH output");

  // A third party cannot unwrap.
  let wrongRecipientRejected = false;
  try {
    await sharing.unwrapDekFromShare({
      ...share,
      senderPublicKey: alice.publicKey,
      recipientPrivateKey: mallory.privateKey,
      aead,
    });
  } catch {
    wrongRecipientRejected = true;
  }
  if (!wrongRecipientRejected) throw new Error("wrong recipient should be rejected");

  // ── Sharing: legacy v1 shares still open ───────────────────────────────
  const legacyNonce = core.randomBytes(24);
  const legacyWrapped = aead.encrypt({
    key: sharedKey(alice.privateKey, bob.publicKey),
    nonce: legacyNonce,
    plaintext: dek,
    associatedData: core.utf8ToBytes("pmv2:share-dek-wrap:v1"),
  });
  const legacyUnwrapped = await sharing.unwrapDekFromShare({
    wrappedDek: legacyWrapped,
    wrapNonce: legacyNonce,
    senderPublicKey: alice.publicKey,
    recipientPrivateKey: bob.privateKey,
    aead,
  });
  if (Buffer.compare(legacyUnwrapped, dek) !== 0) {
    throw new Error("legacy v1 share should still unwrap");
  }

  console.log("crypto smoke check passed");
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
