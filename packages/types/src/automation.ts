export interface ProfileAutomationConfig {
  schemaVersion: 1;
  jevEnabled: boolean;
}

export type AutomationConfigDiagnostic = "AUTOMATION_CONFIG_INVALID" | "AUTOMATION_SCHEMA_UNSUPPORTED";

export interface ProfileAutomationState {
  config: ProfileAutomationConfig;
  revision: number;
  diagnostic?: AutomationConfigDiagnostic;
}

export interface JevSettings {
  schemaVersion: 1;
  model: "jev-1.14.0";
}

export const DEFAULT_JEV_MODEL = "jev-1.14.0" as const;

export function defaultAutomationConfig(): ProfileAutomationConfig {
  return { schemaVersion: 1, jevEnabled: false };
}

export function defaultJevSettings(): JevSettings {
  return { schemaVersion: 1, model: DEFAULT_JEV_MODEL };
}

/** Decode persisted data without making ordinary profile reads depend on Jev. */
export function parseAutomationConfig(value: unknown): Pick<ProfileAutomationState, "config" | "diagnostic"> {
  if (value === undefined || value === null) return { config: defaultAutomationConfig() };
  let parsed = value;
  if (typeof value === "string") {
    try { parsed = JSON.parse(value); }
    catch { return { config: defaultAutomationConfig(), diagnostic: "AUTOMATION_CONFIG_INVALID" }; }
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { config: defaultAutomationConfig(), diagnostic: "AUTOMATION_CONFIG_INVALID" };
  }
  const record = parsed as Record<string, unknown>;
  if (record.schemaVersion !== 1) {
    return { config: defaultAutomationConfig(), diagnostic: "AUTOMATION_SCHEMA_UNSUPPORTED" };
  }
  if (typeof record.jevEnabled !== "boolean" || Object.keys(record).some(key => key !== "schemaVersion" && key !== "jevEnabled")) {
    return { config: defaultAutomationConfig(), diagnostic: "AUTOMATION_CONFIG_INVALID" };
  }
  return { config: { schemaVersion: 1, jevEnabled: record.jevEnabled } };
}

export function isJevSettings(value: unknown): value is JevSettings {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const settings = value as Record<string, unknown>;
  return settings.schemaVersion === 1 && settings.model === DEFAULT_JEV_MODEL
    && Object.keys(settings).every(key => key === "schemaVersion" || key === "model");
}
