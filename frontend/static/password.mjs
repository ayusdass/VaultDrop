// p1 = 16-byte salt, 12-byte IV, and AES-GCM ciphertext for the 32-byte file key.
// The version fixes the KDF cost so a link cannot choose its own work factor.
const ITERATIONS = 600_000;
const SALT_BYTES = 16;
const IV_BYTES = 12;
const WRAPPED_BYTES = 48;
const PREFIX = "#p1.";
const AAD = new TextEncoder().encode("VaultDrop file key p1");

// 16 characters from 32 easy-to-read ones: 80 random bits, far beyond guessing.
const EASY_CHARACTERS = "abcdefghijkmnpqrstuvwxyz23456789";
export function suggestPassword() {
  const letters = Array.from(crypto.getRandomValues(new Uint8Array(16)), byte => EASY_CHARACTERS[byte % 32]).join("");
  return letters.match(/.{4}/g).join("-");
}

export function isPasswordLink(fragment) {
  return fragment.startsWith(PREFIX);
}

export function encodeFragmentBytes(bytes) {
  return btoa(String.fromCharCode(...bytes)).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

export function decodeFragmentBytes(encoded, length) {
  if (!/^[A-Za-z0-9_-]+$/.test(encoded) || encoded.length !== Math.ceil(length * 4 / 3)) {
    throw new Error("Invalid share link.");
  }
  const binary = atob(encoded.replaceAll("-", "+").replaceAll("_", "/"));
  const bytes = Uint8Array.from(binary, (character) => character.charCodeAt(0));
  if (bytes.length !== length || encodeFragmentBytes(bytes) !== encoded) throw new Error("Invalid share link.");
  return bytes;
}

async function derive(password, salt, usage) {
  if (typeof password !== "string" || !password.length || password.length > 256) {
    throw new Error("Enter a password up to 256 characters.");
  }
  const passwordBytes = new TextEncoder().encode(password);
  const material = await crypto.subtle.importKey("raw", passwordBytes, "PBKDF2", false, ["deriveKey"]);
  passwordBytes.fill(0);
  return crypto.subtle.deriveKey(
    {name: "PBKDF2", hash: "SHA-256", salt, iterations: ITERATIONS}, material,
    {name: "AES-GCM", length: 256}, false, [usage],
  );
}

export async function wrapFileKey(fileKey, password) {
  const bytes = new Uint8Array(SALT_BYTES + IV_BYTES + WRAPPED_BYTES);
  const salt = crypto.getRandomValues(bytes.subarray(0, SALT_BYTES));
  const iv = crypto.getRandomValues(bytes.subarray(SALT_BYTES, SALT_BYTES + IV_BYTES));
  const wrappingKey = await derive(password, salt, "encrypt");
  const wrapped = await crypto.subtle.encrypt({name: "AES-GCM", iv, additionalData: AAD}, wrappingKey, fileKey);
  bytes.set(new Uint8Array(wrapped), SALT_BYTES + IV_BYTES);
  return PREFIX + encodeFragmentBytes(bytes);
}

export async function unwrapFileKey(fragment, password) {
  const bytes = decodeFragmentBytes(fragment.slice(PREFIX.length), SALT_BYTES + IV_BYTES + WRAPPED_BYTES);
  const salt = bytes.subarray(0, SALT_BYTES);
  const iv = bytes.subarray(SALT_BYTES, SALT_BYTES + IV_BYTES);
  const wrappingKey = await derive(password, salt, "decrypt");
  return new Uint8Array(await crypto.subtle.decrypt(
    {name: "AES-GCM", iv, additionalData: AAD}, wrappingKey, bytes.subarray(SALT_BYTES + IV_BYTES),
  ));
}
