export function extensionError(
  code: string,
  detail?: string,
): Error & { errorCode: string; detail?: string } {
  return Object.assign(new Error(code), { errorCode: code, ...(detail ? { detail } : {}) });
}

export function extensionNeed(
  value: unknown,
  code = "EXT_ARCHIVE_UNSAFE",
  detail?: string,
): asserts value {
  if (!value) throw extensionError(code, detail);
}

export function extensionErrorCode(error: unknown): string {
  const code = (error as { errorCode?: string; code?: string })?.errorCode;
  if (code) return code;
  if ((error as { code?: string })?.code === "ENOSPC") return "EXT_DISK_FULL";
  return "EXT_OPERATION_FAILED";
}
