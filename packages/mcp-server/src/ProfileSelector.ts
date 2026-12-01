import type { Tool } from "@modelcontextprotocol/sdk/types.js";
import type { ProfileManager } from "@multizen/profile-manager";

export const PROFILE_NUMBER_SCHEMA = {
  type: "integer", minimum: 1, maximum: Number.MAX_SAFE_INTEGER,
  description: "Stable environment number returned by list_profiles, unique in this installation. Never a list index. Existing profile_id remains supported; supplied selectors must agree.",
} as const;

/** Public alias schema; internal gateways still receive canonical UUIDs. */
export function withProfileNumber(schema: Tool["inputSchema"]): Tool["inputSchema"] {
  const properties = schema.properties ?? {};
  if (!properties.profile_id && !properties.page_scope) return schema;
  const required = schema.required ?? [];
  return { ...schema, properties: { ...properties, profile_number: PROFILE_NUMBER_SCHEMA },
    ...(required.includes("profile_id") ? {
      required: required.filter(key => key !== "profile_id"),
      allOf: [...(Array.isArray(schema.allOf) ? schema.allOf : []), { anyOf: [{ required: ["profile_id"] }, { required: ["profile_number"] }] }],
    } : {}),
  };
}

function fail(code: string): never { throw Object.assign(new Error(code), { code }); }

export function resolveProfileNumber(args: Record<string, unknown>, schema: Tool["inputSchema"] | undefined,
  profiles: Pick<ProfileManager, "getIdByNumber">, historical = false): Record<string, unknown> {
  if (args.profile_number === undefined) return args;
  if (!schema?.properties?.profile_id && !schema?.properties?.page_scope) fail("INVALID_INPUT");
  const number = args.profile_number;
  if (typeof number !== "number" || !Number.isSafeInteger(number) || number < 1) fail("INVALID_INPUT");
  const profileId = profiles.getIdByNumber(number, historical);
  if (!profileId) fail("PROFILE_NUMBER_NOT_FOUND");
  if (args.profile_id !== undefined && args.profile_id !== profileId) fail("PROFILE_SELECTOR_MISMATCH");
  const scope = args.page_scope;
  if (scope && typeof scope === "object" && "profile_id" in scope && scope.profile_id !== profileId) fail("PROFILE_SELECTOR_MISMATCH");
  const { profile_number: _number, ...canonical } = args;
  // A page scope remains mandatory for ref-based actions. A number cannot
  // manufacture a scope, revive stale refs, or silently switch the selected tab.
  return schema.properties.profile_id ? { ...canonical, profile_id: profileId } : canonical;
}
