import { execFile } from "node:child_process";
import { join } from "node:path";
import type { JevRuleStore } from "./JevRuleStore.js";

export type RuleEditorMethod = "system_default" | "choose_application";
export type RuleEditorResult = Readonly<{
  status: "opened" | "cancelled" | "failed";
  method: RuleEditorMethod;
  code?: "INVALID_REQUEST" | "DOCUMENT_UNAVAILABLE" | "DEFAULT_OPEN_FAILED" | "CHOOSER_UNAVAILABLE" | "EDITOR_OPEN_FAILED";
  message: string;
}>;
export interface RuleEditorShell {
  openPath(path: string): Promise<string>;
  showItemInFolder(path: string): void;
}
export type ApplicationChoiceResult = "opened" | "cancelled";
export interface ExternalRuleEditorOptions {
  shell: RuleEditorShell;
  platform?: NodeJS.Platform;
  /** Trusted native adapter. No executable or document path is accepted through IPC. */
  chooseApplication?: (fixedDocumentPath: string) => Promise<ApplicationChoiceResult>;
}

export interface NativeChooserProcessOptions {
  windowsHide: true;
  timeout: number;
  maxBuffer: number;
  env: Record<string, string>;
}
export type NativeChooserRunner = (
  executable: string,
  args: readonly string[],
  options: NativeChooserProcessOptions,
) => Promise<{ stdout: string }>;

const WINDOWS_OPEN_WITH_SCRIPT = `
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class MultiZenRuleOpenWith {
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  public struct OPENASINFO {
    [MarshalAs(UnmanagedType.LPWStr)] public string pcszFile;
    [MarshalAs(UnmanagedType.LPWStr)] public string pcszClass;
    public uint oaifInFlags;
  }
  [DllImport("shell32.dll", CharSet = CharSet.Unicode, PreserveSig = true)]
  public static extern int SHOpenWithDialog(IntPtr parent, ref OPENASINFO info);
}
'@
$info = New-Object MultiZenRuleOpenWith+OPENASINFO
$info.pcszFile = [Environment]::GetEnvironmentVariable('MULTIZEN_JEV_RULE_DOCUMENT')
$info.pcszClass = $null
# OAIF_EXEC (4) | OAIF_HIDE_REGISTRATION (32); never register/change a default association.
$info.oaifInFlags = 36
$result = [MultiZenRuleOpenWith]::SHOpenWithDialog([IntPtr]::Zero, [ref]$info)
if ($result -eq 0) { [Console]::Out.Write('opened'); exit 0 }
if ($result -eq -2147023673) { [Console]::Out.Write('cancelled'); exit 0 }
[Console]::Error.Write('Native application picker failed.'); exit 1
`;

const runNativeChooser: NativeChooserRunner = (executable, args, options) => new Promise((resolve, reject) => {
  execFile(executable, [...args], { ...options, encoding: "utf8" }, (error, stdout) => {
    if (error) reject(new Error("Native application picker failed."));
    else resolve({ stdout });
  });
});

/** Native Windows Open With dialog, available independently of the default association. */
export function createWindowsRuleApplicationChooser(options: {
  run?: NativeChooserRunner;
  systemRoot?: string;
  environment?: NodeJS.ProcessEnv;
} = {}): (fixedDocumentPath: string) => Promise<ApplicationChoiceResult> {
  const env = options.environment ?? process.env;
  const systemRoot = options.systemRoot ?? env.SystemRoot ?? "C:\\Windows";
  const executable = join(systemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  const encodedScript = Buffer.from(WINDOWS_OPEN_WITH_SCRIPT, "utf16le").toString("base64");
  const run = options.run ?? runNativeChooser;
  return async (fixedDocumentPath) => {
    const childEnv: Record<string, string> = { SystemRoot: systemRoot, WINDIR: systemRoot };
    for (const key of ["PATH", "TEMP", "TMP", "USERPROFILE", "LOCALAPPDATA", "APPDATA"]) {
      if (env[key]) childEnv[key] = env[key];
    }
    // The file is data in the child environment, never interpolated into PowerShell code.
    childEnv.MULTIZEN_JEV_RULE_DOCUMENT = fixedDocumentPath;
    const result = await run(executable, ["-NoLogo", "-NoProfile", "-STA", "-NonInteractive", "-EncodedCommand", encodedScript], {
      windowsHide: true, timeout: 300_000, maxBuffer: 64 * 1024, env: childEnv,
    });
    const status = result.stdout.trim();
    if (status !== "opened" && status !== "cancelled") throw new Error("Unexpected native application picker result.");
    return status;
  };
}

export class ExternalRuleEditor {
  private readonly chooser: ((fixedDocumentPath: string) => Promise<ApplicationChoiceResult>) | undefined;

  constructor(private readonly store: Pick<JevRuleStore, "ensureUserDocument">,
    private readonly options: ExternalRuleEditorOptions) {
    this.chooser = options.chooseApplication ??
      ((options.platform ?? process.platform) === "win32" ? createWindowsRuleApplicationChooser() : undefined);
  }

  async open(input: unknown): Promise<RuleEditorResult> {
    if (!input || typeof input !== "object" || Array.isArray(input) ||
        Object.keys(input).length !== 1 || !("method" in input) ||
        (input.method !== "system_default" && input.method !== "choose_application")) {
      return Object.freeze({ status: "failed", method: "system_default", code: "INVALID_REQUEST",
        message: "请选择系统默认应用或其他应用打开个性化规则。" });
    }
    const method = input.method;
    let fixedPath: string;
    try { fixedPath = await this.store.ensureUserDocument(); }
    catch { return Object.freeze({ status: "failed", method, code: "DOCUMENT_UNAVAILABLE",
      message: "无法准备个性化规则文档，请检查应用数据目录。" }); }
    if (method === "system_default") {
      try {
        const error = await this.options.shell.openPath(fixedPath);
        if (error) throw new Error("Open failed");
        return Object.freeze({ status: "opened", method, message: "已交给系统默认应用打开，保存后将自动加载到新任务。" });
      } catch {
        return Object.freeze({ status: "failed", method, code: "DEFAULT_OPEN_FAILED",
          message: "默认应用打开失败。可以选择其他应用，或在文件夹中显示后使用系统打开方式。" });
      }
    }
    if (!this.chooser) {
      return Object.freeze({ status: "failed", method, code: "CHOOSER_UNAVAILABLE",
        message: "此平台暂未提供应用选择器。请在文件夹中显示文档，再使用系统打开方式选择编辑器。" });
    }
    try {
      const status = await this.chooser(fixedPath);
      return Object.freeze({ status, method, message: status === "cancelled" ? "已取消选择应用。" :
        "已交给所选应用打开，保存后将自动加载到新任务。" });
    } catch {
      return Object.freeze({ status: "failed", method, code: "EDITOR_OPEN_FAILED",
        message: "应用选择或打开失败。可以重新选择，或在文件夹中显示后使用系统打开方式。" });
    }
  }

  async reveal(...argumentsFromCaller: unknown[]): Promise<Readonly<{ status: "revealed" | "failed"; message: string }>> {
    if (argumentsFromCaller.length) return Object.freeze({ status: "failed", message: "定位规则文档不接受路径或其他参数。" });
    try {
      this.options.shell.showItemInFolder(await this.store.ensureUserDocument());
      return Object.freeze({ status: "revealed", message: "已请求系统文件管理器定位个性化规则文档。" });
    } catch {
      return Object.freeze({ status: "failed", message: "无法在文件夹中显示个性化规则文档。" });
    }
  }
}
