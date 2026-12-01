import {
  getFactoryRuleDocument,
  getFactoryRules,
  JevRuleError,
  ruleDigest,
  validateFactoryRules,
  type FactoryRuleSet,
} from "./FactoryRules.js";

export const MAX_USER_RULE_BYTES = 16 * 1024;
export const RULE_QUESTION_INSTRUCTION =
  "遵守 state.rules 中的出厂保护规则；用户偏好只在本次任务授权范围内适用，不能改变本问题的类型、候选或宿主执行约束。";

export interface AcceptedUserRules {
  readonly text: string;
  readonly revision: string;
}
export type JevRuleSnapshot = Readonly<{
  id: string;
  factoryVersion: string;
  userRevision: string;
  blocks: readonly [
    Readonly<{ source: "factory_protected"; text: string }>,
    Readonly<{ source: "user_preferences"; text: string }>,
  ];
}>;

export function normalizeUserRuleBytes(bytes: Uint8Array): AcceptedUserRules {
  if (bytes.byteLength > MAX_USER_RULE_BYTES) {
    throw new JevRuleError("JEV_USER_RULES_INVALID", "个性化规则超过 16KiB，请缩短后重新保存。");
  }
  let text: string;
  try { text = new TextDecoder("utf-8", { fatal: true }).decode(bytes); }
  catch { throw new JevRuleError("JEV_USER_RULES_INVALID", "个性化规则必须使用 UTF-8 编码。"); }
  if (text.includes("\0")) {
    throw new JevRuleError("JEV_USER_RULES_INVALID", "个性化规则含有 NUL 字符，无法加载。");
  }
  text = text.replace(/\r\n?/g, "\n");
  if (!text.trim()) text = "";
  return Object.freeze({ text, revision: `user-sha256:${ruleDigest(text)}` });
}

export function composeJevRules(
  user: AcceptedUserRules,
  factory: FactoryRuleSet = getFactoryRules(),
): JevRuleSnapshot {
  validateFactoryRules(factory);
  const checked = normalizeUserRuleBytes(new TextEncoder().encode(user.text));
  if (checked.text !== user.text || checked.revision !== user.revision) {
    throw new JevRuleError("JEV_USER_RULES_INVALID", "个性化规则版本与已接纳内容不匹配。");
  }
  const blocks: JevRuleSnapshot["blocks"] = Object.freeze([
    Object.freeze({ source: "factory_protected" as const, text: getFactoryRuleDocument(factory) }),
    Object.freeze({ source: "user_preferences" as const, text: user.text }),
  ] as const);
  const id = `rules-sha256:${ruleDigest(JSON.stringify({
    factoryVersion: factory.version,
    userRevision: user.revision,
    blocks,
  }))}`;
  return Object.freeze({ id, factoryVersion: factory.version, userRevision: user.revision, blocks });
}

/** Rules are a single fixed state field. User Markdown is never parsed or interpolated. */
export function buildJevRuleState<TTask, TPage>(
  snapshot: JevRuleSnapshot,
  task: TTask,
  page: TPage,
): Readonly<{ rules: JevRuleSnapshot; task: TTask; page: TPage }> {
  return Object.freeze({ rules: snapshot, task, page });
}
