import { safeStorage } from "electron";
import { networkError } from "@multizen/types";
import type { ProxySecretCodec } from "@multizen/profile-manager";

function requireEncryption(): void {
  if (!safeStorage.isEncryptionAvailable() || (process.platform === "linux" && safeStorage.getSelectedStorageBackend() === "basic_text")) throw networkError("PROXY_SECRET_UNAVAILABLE");
}
export const proxySecrets: ProxySecretCodec = {
  encrypt(value) { requireEncryption(); return safeStorage.encryptString(value); },
  decrypt(value) { requireEncryption(); return safeStorage.decryptString(value); },
};
