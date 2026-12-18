import { useEffect, useState } from "react";
import { RulesMemoryPanel } from "./RulesMemoryPanel";

const PROVIDERS = [
  { id: "openai", label: "OpenAI 兼容（DeepSeek / Moonshot…）" },
  { id: "anthropic", label: "Anthropic" },
  { id: "xai", label: "xAI" },
  { id: "ollama", label: "Ollama（本地）" },
  { id: "custom", label: "自定义 OpenAI-compatible" },
] as const;

type Snapshot = {
  activeProvider: string;
  model: string;
  baseUrl: string;
  permissionMode: string;
  sandbox: string;
  imageInput: boolean;
  managedPolicy?: {
    maxPermissionMode?: string;
    enforcedSandbox?: string;
    allowedProviders?: string[];
    disableWebTools?: boolean;
    disableWorkspaceHooks?: boolean;
  };
  hasApiKey: boolean;
  configPath: string;
};

export function SettingsDrawer(props: {
  open: boolean;
  onClose: () => void;
  onSaved?: (s: Snapshot) => void;
}) {
  const [provider, setProvider] = useState("");
  const [model, setModel] = useState("");
  const [baseUrl, setBaseUrl] = useState("");
  const [permissionMode, setPermissionMode] = useState("ask");
  const [sandbox, setSandbox] = useState("workspace");
  const [imageInput, setImageInput] = useState(false);
  const [managedPolicy, setManagedPolicy] = useState<Snapshot["managedPolicy"]>(undefined);
  const [apiKey, setApiKey] = useState("");
  const [hasKey, setHasKey] = useState(false);
  const [configPath, setConfigPath] = useState("");
  const [mailEngineer, setMailEngineer] = useState("");
  const [mailDefaultCc, setMailDefaultCc] = useState("");
  const [mailSignature, setMailSignature] = useState("");
  const [mailAutoOpenMode, setMailAutoOpenMode] = useState<"mailto" | "outlook" | "off">("mailto");
  const [kustoEnabled, setKustoEnabled] = useState(true);
  const [kustoCloud, setKustoCloud] = useState<"AzureChinaCloud" | "AzureCloud">("AzureChinaCloud");
  const [kustoAuthMethod, setKustoAuthMethod] = useState<"azure-cli" | "service-principal">("azure-cli");
  const [kustoCustomClusters, setKustoCustomClusters] = useState("");
  const [kustoEpassAutoRenew, setKustoEpassAutoRenew] = useState(true);
  const [kustoClusterCount, setKustoClusterCount] = useState(19);
  const [kustoExternal, setKustoExternal] = useState(false);
  const [kustoAuthBusy, setKustoAuthBusy] = useState(false);
  const [kustoAuthText, setKustoAuthText] = useState<string | null>(null);
  const [epassBusy, setEpassBusy] = useState(false);
  const [epassIsWin, setEpassIsWin] = useState(true);
  const [epassWatching, setEpassWatching] = useState(false);
  const [epassPinBlocked, setEpassPinBlocked] = useState(false);
  const [epassPinRemMin, setEpassPinRemMin] = useState(0);
  const [epassMissingDeps, setEpassMissingDeps] = useState<string[]>([]);
  const [epassSummary, setEpassSummary] = useState<string | null>(null);
  const [epassFeedback, setEpassFeedback] = useState<string | null>(null);
  const [voiceEngine, setVoiceEngine] = useState<"auto" | "api" | "windows-winrt" | "windows-dictation">("auto");
  const [voiceLanguage, setVoiceLanguage] = useState("zh-CN");
  const [voiceApiBaseUrl, setVoiceApiBaseUrl] = useState("");
  const [voiceApiModel, setVoiceApiModel] = useState("whisper-1");
  const [voiceApiKey, setVoiceApiKey] = useState("");
  const [voiceHasKey, setVoiceHasKey] = useState(false);
  const [voiceAutoSend, setVoiceAutoSend] = useState(false);
  const [voiceResolvedEngine, setVoiceResolvedEngine] = useState<string>("api");
  const [voiceWinrtReady, setVoiceWinrtReady] = useState(false);
  const [voiceIsWin, setVoiceIsWin] = useState(true);
  const [status, setStatus] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!props.open) return;
    void window.wanwu.settings.get().then((s) => {
      const configured = Boolean(s.model?.trim());
      setProvider(configured ? s.activeProvider : "");
      setModel(s.model ?? "");
      setBaseUrl(s.baseUrl);
      setPermissionMode(s.permissionMode || "ask");
      setSandbox(s.sandbox || "workspace");
      setImageInput(Boolean(s.imageInput));
      setManagedPolicy(s.managedPolicy);
      setHasKey(s.hasApiKey);
      setConfigPath(s.configPath);
      setApiKey("");
      setStatus(null);
    });
    void window.wanwu.mail.getProfile().then((p) => {
      setMailEngineer(p.engineerName);
      setMailDefaultCc(p.defaultCc);
      setMailSignature(p.signature);
      setMailAutoOpenMode(p.autoOpenMode ?? (p.autoOpenDraft ? "outlook" : "off"));
    }).catch(() => undefined);
    void window.wanwu.kusto.getStatus().then((k) => {
      setKustoEnabled(k.enabled);
      setKustoCloud(k.cloud);
      setKustoAuthMethod(k.authMethod);
      setKustoCustomClusters(k.customClustersText);
      setKustoEpassAutoRenew(k.epassAutoRenew !== false);
      setKustoClusterCount(k.builtinClusterCount);
      setKustoExternal(k.hasExternalOverride);
      setKustoAuthText(null);
    }).catch(() => undefined);
    void refreshEpassStatus();
    void window.wanwu.voice.getConfig(true).then((v) => {
      setVoiceEngine(v.engine);
      setVoiceLanguage(v.language);
      setVoiceApiBaseUrl(v.apiBaseUrl);
      setVoiceApiModel(v.apiModel);
      setVoiceHasKey(v.hasApiKey);
      setVoiceApiKey("");
      setVoiceAutoSend(v.autoSend);
      setVoiceResolvedEngine(v.resolvedAutoEngine);
      setVoiceWinrtReady(v.winrtPrivacyAccepted);
      setVoiceIsWin(v.isWindows);
    }).catch(() => undefined);
  }, [props.open]);

  useEffect(() => {
    if (!props.open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") props.onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [props.open, props.onClose]);

  if (!props.open) return null;

  async function refreshEpassStatus(): Promise<void> {
    try {
      const ep = await window.wanwu.epass.getStatus();
      setEpassIsWin(ep.isWindows);
      setEpassWatching(ep.watching);
      const st = ep.status;
      setEpassPinBlocked(Boolean(st?.pin_blocked));
      setEpassPinRemMin(st?.pin_blocked ? Math.max(1, Math.ceil((st.pin_remaining_sec || 0) / 60)) : 0);
      if (!ep.isWindows) {
        setEpassSummary("仅支持 Windows 环境");
        return;
      }
      if (!ep.available || !st) {
        setEpassSummary(
          `运行时未就绪：${ep.error || "请先确认本机已安装 Python 3"}（已配置规则 ${ep.configuredCertCount} 条）`,
        );
        return;
      }
      const parts: string[] = [];
      parts.push(
        st.token_ok
          ? `Token 有效（余 ${st.token_remaining_min ?? "?"} 分钟）`
          : "Token 未登录/已失效",
      );
      parts.push(
        st.matched_cert
          ? `读卡命中：${st.matched_cert.rule}`
          : ep.configuredCertCount > 0
            ? `未命中已配置证书（库内 ${st.cert_count ?? 0} 张）`
            : "尚未配置账号/证书",
      );
      if (st.pin_blocked) {
        parts.push(`⚠ PIN 冷却中（余 ${Math.max(1, Math.ceil((st.pin_remaining_sec || 0) / 60))} 分钟）`);
      }
      if (ep.watching) parts.push("后台守护运行中");
      setEpassSummary(parts.join(" · "));
    } catch {
      setEpassSummary(null);
    }
  }

  async function save(): Promise<void> {
    setBusy(true);
    setStatus(null);
    try {
      if (!provider.trim()) {
        setStatus("请选择 Provider，并填写模型 ID。");
        return;
      }
      if (!model.trim()) {
        setStatus("请填写模型 ID（例如你在服务商控制台看到的 model 名称）。");
        return;
      }
      if (provider === "custom" && !baseUrl.trim()) {
        setStatus("自定义 Provider 需要填写 Base URL。");
        return;
      }
      const s = await window.wanwu.settings.save({
        activeProvider: provider,
        model,
        baseUrl,
        permissionMode,
        sandbox,
        imageInput,
        apiKey: apiKey.trim() ? apiKey : undefined,
      });
      setHasKey(s.hasApiKey);
      setPermissionMode(s.permissionMode);
      setSandbox(s.sandbox);
      setManagedPolicy(s.managedPolicy);
      setApiKey("");
      await window.wanwu.mail.saveProfile({
        engineerName: mailEngineer,
        defaultCc: mailDefaultCc,
        signature: mailSignature,
        autoOpenMode: mailAutoOpenMode,
        autoOpenDraft: mailAutoOpenMode !== "off",
      });
      await window.wanwu.kusto.saveConfig({
        enabled: kustoEnabled,
        cloud: kustoCloud,
        authMethod: kustoAuthMethod,
        customClustersText: kustoCustomClusters,
        epassAutoRenew: kustoEpassAutoRenew,
      });
      const vSaved = await window.wanwu.voice.saveConfig({
        engine: voiceEngine,
        language: voiceLanguage,
        apiBaseUrl: voiceApiBaseUrl,
        apiModel: voiceApiModel,
        apiKey: voiceApiKey.trim() ? voiceApiKey : undefined,
        autoSend: voiceAutoSend,
      });
      setVoiceHasKey(vSaved.hasApiKey);
      setVoiceApiKey("");
      setVoiceResolvedEngine(vSaved.resolvedAutoEngine);
      setVoiceWinrtReady(vSaved.winrtPrivacyAccepted);
      setStatus("已保存。新的 Agent 会话将使用此配置。");
      props.onSaved?.(s);
      // Force ACP restart so credentials/config take effect
      await window.wanwu.acp.dispose();
    } catch (err) {
      setStatus(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  const policyHints: string[] = [];
  if (managedPolicy?.maxPermissionMode) policyHints.push(`权限≤${managedPolicy.maxPermissionMode}`);
  if (managedPolicy?.enforcedSandbox) policyHints.push(`沙箱≥${managedPolicy.enforcedSandbox}`);
  if (managedPolicy?.disableWebTools) policyHints.push("禁用联网工具");
  if (managedPolicy?.disableWorkspaceHooks) policyHints.push("禁用仓库 Hooks");

  return (
    <div className="drawer-backdrop" role="presentation" onClick={props.onClose}>
      <aside
        className="drawer"
        role="dialog"
        aria-modal="true"
        aria-labelledby="settings-title"
        onClick={(e) => e.stopPropagation()}
      >
        <header className="drawer-head">
          <div>
            <h2 id="settings-title">模型与安全策略</h2>
            <p className="drawer-sub">BYOK · 密钥仅写入本机 `~/.wanwu/credentials.env`，工具输出与会话默认开启 DLP 密钥脱敏</p>
          </div>
          <button type="button" className="btn" onClick={props.onClose} aria-label="关闭设置">
            关闭
          </button>
        </header>

        <form
          className="settings-form"
          onSubmit={(e) => {
            e.preventDefault();
            void save();
          }}
        >
          {policyHints.length ? (
            <div className="policy-banner" role="status">
              <strong>企业托管策略已生效：</strong>
              {policyHints.join(" · ")}
            </div>
          ) : null}

          {!model.trim() && !hasKey ? (
            <p className="field-hint">
              尚未配置模型：请选择 Provider，填写模型 ID 与 API Key 后点「保存设置」。
            </p>
          ) : null}

          <label className="field">
            <span className="field-label">Provider</span>
            <select
              value={provider}
              onChange={(e) => {
                const next = e.target.value;
                setProvider(next);
                if (next === "openai" || next === "anthropic" || next === "xai") {
                  setImageInput(true);
                }
              }}
            >
              <option value="">未配置 — 请选择</option>
              {PROVIDERS.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.label}
                </option>
              ))}
            </select>
          </label>

          <label className="field">
            <span className="field-label">模型</span>
            <input
              value={model}
              onChange={(e) => setModel(e.target.value)}
              placeholder="填写服务商提供的 model 名称"
              autoComplete="off"
            />
          </label>

          <label className="field">
            <span className="field-label">Base URL（可选）</span>
            <input
              value={baseUrl}
              onChange={(e) => setBaseUrl(e.target.value)}
              placeholder="OpenAI 兼容 API / 企业网关根地址（按需填写）"
              autoComplete="off"
            />
          </label>

          <label className="field field-checkbox">
            <input
              type="checkbox"
              checked={imageInput}
              onChange={(e) => setImageInput(e.target.checked)}
            />
            <span>模型支持图片/多模态输入（企业自定义网关 / Ollama 视觉模型请勾选）</span>
          </label>

          <label className="field">
            <span className="field-label">权限模式</span>
            <select value={permissionMode} onChange={(e) => setPermissionMode(e.target.value)}>
              <option value="ask">ask · 每次确认（WebFetch / 写文件 / 中高危命令）</option>
              <option value="accept-edits">accept-edits · 自动改文件并联网</option>
              <option value="accept-all">accept-all · 最宽松（仍阻止硬拦截命令）</option>
            </select>
          </label>

          <label className="field">
            <span className="field-label">命令沙箱（Harness Sandbox）</span>
            <select value={sandbox} onChange={(e) => setSandbox(e.target.value)}>
              <option value="workspace">workspace · 工作区路径隔离（推荐默认）</option>
              <option value="strict">strict · 严格隔离 + 断网（需 Docker/bwrap/Seatbelt）</option>
              <option value="off">off · 关闭沙箱（仅限可信本地环境）</option>
            </select>
          </label>

          <label className="field">
            <span className="field-label">API Key {hasKey ? "· 已配置（留空不改）" : ""}</span>
            <input
              type="password"
              value={apiKey}
              onChange={(e) => setApiKey(e.target.value)}
              placeholder={hasKey ? "••••••••（输入新密钥以替换）" : "粘贴 API Key"}
              autoComplete="off"
            />
          </label>

          <p className="field-hint">配置文件：{configPath || "~/.wanwu/config.toml"}</p>

          <details className="mail-profile-box" open>
            <summary>
              Kusto MCP 原生集成（已内置 {kustoClusterCount} 个中国区集群
              {kustoExternal ? " · 已由 mcp.toml 覆盖" : kustoEnabled ? " · 已启用" : " · 已关闭"}）
            </summary>
            <div className="mail-profile-fields">
              <label className="field-checkbox">
                <input
                  type="checkbox"
                  checked={kustoEnabled}
                  onChange={(e) => setKustoEnabled(e.target.checked)}
                />
                <span>启用原生内置 Kusto MCP（零 npx 依赖 · 只读安全模式 · 全模式可用）</span>
              </label>
              <label className="field">
                <span className="field-label">Azure 云环境</span>
                <select
                  value={kustoCloud}
                  onChange={(e) =>
                    setKustoCloud(e.target.value === "AzureCloud" ? "AzureCloud" : "AzureChinaCloud")
                  }
                >
                  <option value="AzureChinaCloud">AzureChinaCloud · 世纪互联中国区 (*.kusto.chinacloudapi.cn)</option>
                  <option value="AzureCloud">AzureCloud · 国际版 (*.kusto.windows.net)</option>
                </select>
              </label>
              <label className="field">
                <span className="field-label">认证方式</span>
                <select
                  value={kustoAuthMethod}
                  onChange={(e) =>
                    setKustoAuthMethod(e.target.value === "service-principal" ? "service-principal" : "azure-cli")
                  }
                >
                  <option value="azure-cli">azure-cli · 复用本机 az login 登录态（推荐）</option>
                  <option value="service-principal">service-principal · 环境变量 AZURE_TENANT_ID / CLIENT_ID / SECRET</option>
                </select>
              </label>
              <div className="kusto-auth-actions">
                <button
                  type="button"
                  className="btn"
                  disabled={kustoAuthBusy}
                  onClick={() => {
                    setKustoAuthBusy(true);
                    setKustoAuthText("正在检测 Azure CLI 登录状态…");
                    void window.wanwu.kusto
                      .checkAuth()
                      .then((r) => {
                        if (r.loggedIn) {
                          setKustoAuthText(
                            `已登录 ✓ · 云=${r.cloud || "?"} · 账号=${r.user || "?"} · 订阅=${r.subscription || "?"}`,
                          );
                        } else {
                          setKustoAuthText(`未登录：${r.error || "请先执行 az login"}`);
                        }
                      })
                      .catch((err: unknown) => {
                        setKustoAuthText(err instanceof Error ? err.message : String(err));
                      })
                      .finally(() => setKustoAuthBusy(false));
                  }}
                >
                  检测 Azure 登录
                </button>
                <button
                  type="button"
                  className="btn"
                  disabled={kustoAuthBusy}
                  onClick={() => {
                    setKustoAuthBusy(true);
                    setKustoAuthText(`正在切换到 ${kustoCloud} 并拉起 az login 浏览器登录…`);
                    void window.wanwu.kusto
                      .login(kustoCloud)
                      .then((r) => {
                        if (r.loggedIn) {
                          setKustoAuthText(
                            `登录成功 ✓ · 云=${r.cloud || kustoCloud} · 账号=${r.user || "?"}`,
                          );
                        } else {
                          setKustoAuthText(`登录未完成：${r.error || "请在终端手动运行 az login"}`);
                        }
                      })
                      .catch((err: unknown) => {
                        setKustoAuthText(err instanceof Error ? err.message : String(err));
                      })
                      .finally(() => setKustoAuthBusy(false));
                  }}
                >
                  一键登录 {kustoCloud === "AzureChinaCloud" ? "中国区" : "国际区"}
                </button>
              </div>
              {kustoAuthText ? <p className="field-hint">{kustoAuthText}</p> : null}

              {epassIsWin ? (
                <div className="epass-panel">
                  <div className="epass-panel-head">
                    <strong>ePass2003 智能卡自动登录与续期</strong>
                    <span className="field-hint" style={{ margin: 0 }}>
                      DPAPI 加密 · Agent 永不接触 PIN
                    </span>
                  </div>
                  <label className="field-checkbox">
                    <input
                      type="checkbox"
                      checked={kustoEpassAutoRenew}
                      onChange={(e) => setKustoEpassAutoRenew(e.target.checked)}
                    />
                    <span>Kusto 遇到 Token 过期/401 时自动调用 ePass 静默续期（仅已插卡且非冷却时触发）</span>
                  </label>
                  {epassSummary ? (
                    <div className={`epass-status-box${epassPinBlocked ? " blocked" : ""}`}>
                      {epassSummary}
                      {epassPinBlocked ? (
                        <div>
                          防锁卡熔断已生效（剩余约 {epassPinRemMin} 分钟，严禁重试）：请点下方「配置账号与智能卡 PIN」修正 PIN。
                        </div>
                      ) : null}
                    </div>
                  ) : null}
                  <div className="kusto-auth-actions">
                    <button
                      type="button"
                      className="btn"
                      disabled={epassBusy}
                      onClick={() => {
                        setEpassBusy(true);
                        setEpassFeedback("正在启动本地 ePass 桌面配置窗…");
                        void window.wanwu.epass
                          .openUi()
                          .then((r) => {
                            setEpassFeedback(r.message);
                            void refreshEpassStatus();
                          })
                          .catch((err: unknown) => setEpassFeedback(err instanceof Error ? err.message : String(err)))
                          .finally(() => setEpassBusy(false));
                      }}
                    >
                      配置账号与智能卡 PIN
                    </button>
                    <button
                      type="button"
                      className="btn"
                      disabled={epassBusy}
                      onClick={() => {
                        setEpassBusy(true);
                        setEpassFeedback("正在执行 ePass 环境与读卡体检…");
                        void window.wanwu.epass
                          .doctor()
                          .then((d) => {
                            setEpassMissingDeps(d.missingDeps);
                            if (!d.available) {
                              setEpassFeedback(`体检失败：${d.error || "请检查 Python 3 环境"}`);
                              return;
                            }
                            const depNote = d.missingDeps.length
                              ? `缺失依赖：${d.missingDeps.join(", ")}`
                              : "依赖 OK (playwright + pywinauto)";
                            const cardNote = d.matched_cert
                              ? `命中证书：${d.matched_cert.rule}`
                              : `读卡器 ${d.readers.length} 个 · 有效证书 ${d.certs.length} 张（未命中规则）`;
                            setEpassFeedback(
                              `Python ${d.python ?? "?"} · ${depNote} · ${cardNote} · 已配置规则 ${d.configured_certs} 条（可解密 PIN ${d.decryptable_pins} 条）`,
                            );
                            void refreshEpassStatus();
                          })
                          .catch((err: unknown) => setEpassFeedback(err instanceof Error ? err.message : String(err)))
                          .finally(() => setEpassBusy(false));
                      }}
                    >
                      体检 ePass 环境
                    </button>
                    {epassMissingDeps.length > 0 ? (
                      <button
                        type="button"
                        className="btn primary"
                        disabled={epassBusy}
                        onClick={() => {
                          setEpassBusy(true);
                          setEpassFeedback("正在安装 Python 依赖（playwright / pywinauto，复用系统 Edge）…");
                          void window.wanwu.epass
                            .installDeps()
                            .then((r) => {
                              setEpassFeedback(r.ok ? `安装成功 ✓：${r.output.slice(-180)}` : `安装失败：${r.output.slice(-220)}`);
                              if (r.ok) setEpassMissingDeps([]);
                              void refreshEpassStatus();
                            })
                            .catch((err: unknown) => setEpassFeedback(err instanceof Error ? err.message : String(err)))
                            .finally(() => setEpassBusy(false));
                        }}
                      >
                        一键安装 Python 依赖
                      </button>
                    ) : null}
                    <button
                      type="button"
                      className="btn"
                      disabled={epassBusy || epassPinBlocked}
                      title={epassPinBlocked ? "PIN 冷却期严禁重试，请先打开配置窗修正 PIN" : "执行一次 ePass 智能卡自动登录"}
                      onClick={() => {
                        setEpassBusy(true);
                        setEpassFeedback("正在执行 ePass 智能卡自动登录（没插卡会自动安静跳过）…");
                        void window.wanwu.epass
                          .login()
                          .then((r) => {
                            setEpassFeedback(r.message);
                            void refreshEpassStatus();
                          })
                          .catch((err: unknown) => setEpassFeedback(err instanceof Error ? err.message : String(err)))
                          .finally(() => setEpassBusy(false));
                      }}
                    >
                      立即 ePass 登录
                    </button>
                    <button
                      type="button"
                      className="btn"
                      disabled={epassBusy}
                      onClick={() => {
                        setEpassBusy(true);
                        const op = epassWatching ? window.wanwu.epass.watchStop() : window.wanwu.epass.watchStart();
                        void op
                          .then((r) => {
                            setEpassWatching(r.watching);
                            setEpassFeedback(r.message);
                            void refreshEpassStatus();
                          })
                          .catch((err: unknown) => setEpassFeedback(err instanceof Error ? err.message : String(err)))
                          .finally(() => setEpassBusy(false));
                      }}
                    >
                      {epassWatching ? "停止后台保活守护" : "启动后台保活守护"}
                    </button>
                    <button
                      type="button"
                      className="btn"
                      disabled={epassBusy}
                      onClick={() => {
                        setEpassBusy(true);
                        void window.wanwu.epass
                          .toggleTask(true)
                          .then((r) => setEpassFeedback(r.message))
                          .catch((err: unknown) => setEpassFeedback(err instanceof Error ? err.message : String(err)))
                          .finally(() => setEpassBusy(false));
                      }}
                    >
                      注册开机自启
                    </button>
                    <button
                      type="button"
                      className="btn"
                      disabled={epassBusy}
                      onClick={() => {
                        void window.wanwu.epass.openLogOrShot("log").then((r) => {
                          if (!r.ok && r.error) setEpassFeedback(`无法打开日志：${r.error}`);
                        });
                      }}
                    >
                      查看日志
                    </button>
                  </div>
                  {epassFeedback ? <p className="field-hint">{epassFeedback}</p> : null}
                </div>
              ) : null}

              <label className="field">
                <span className="field-label">追加自定义 Kusto 集群（可选，每行：集群URL,默认库名）</span>
                <textarea
                  rows={2}
                  value={kustoCustomClusters}
                  onChange={(e) => setKustoCustomClusters(e.target.value)}
                  placeholder="https://mycluster.chinanorth2.kusto.chinacloudapi.cn,MyDatabase"
                />
              </label>
            </div>
          </details>

          <details className="mail-profile-box">
            <summary>
              语音输入识别（快捷键 Alt+V · 当前模式：
              {voiceEngine === "auto"
                ? `自动 → ${
                    voiceResolvedEngine === "windows-winrt"
                      ? "Windows 实时语音"
                      : voiceResolvedEngine === "windows-dictation"
                        ? "Win+H 系统听写"
                        : "语音 API"
                  }`
                : voiceEngine === "windows-winrt"
                  ? "Windows 实时语音"
                  : voiceEngine === "windows-dictation"
                    ? "Win+H 系统听写"
                    : "语音 API"}
              ）
            </summary>
            <div className="mail-profile-fields">
              <label className="field">
                <span className="field-label">识别引擎</span>
                <select
                  value={voiceEngine}
                  onChange={(e) =>
                    setVoiceEngine(
                      e.target.value as "auto" | "api" | "windows-winrt" | "windows-dictation",
                    )
                  }
                >
                  <option value="auto">auto · 智能自动（专用语音 API → Windows 实时语音 → 对话网关 Whisper → Win+H）</option>
                  <option value="api">api · OpenAI 兼容语音转写（Whisper / Azure Whisper / 本地 FunASR / SenseVoice）</option>
                  <option value="windows-winrt">windows-winrt · Windows 原生实时流式语音（零 API 费用，边说边出字）</option>
                  <option value="windows-dictation">windows-dictation · Windows 11 系统听写（Win+H，零配置即开即用）</option>
                </select>
              </label>
              <label className="field">
                <span className="field-label">识别语言</span>
                <select value={voiceLanguage} onChange={(e) => setVoiceLanguage(e.target.value)}>
                  <option value="zh-CN">中文（含 Azure/英文技术词混说）</option>
                  <option value="en-US">English (US)</option>
                  <option value="auto">自动检测语言（Whisper API）</option>
                </select>
              </label>
              <label className="field-checkbox">
                <input
                  type="checkbox"
                  checked={voiceAutoSend}
                  onChange={(e) => setVoiceAutoSend(e.target.checked)}
                />
                <span>语音识别完成后自动发送指令（不勾选则先填入输入框，确认后再发）</span>
              </label>
              <label className="field">
                <span className="field-label">专用语音 API 地址（可选；留空自动复用当前 OpenAI 兼容网关）</span>
                <input
                  value={voiceApiBaseUrl}
                  onChange={(e) => setVoiceApiBaseUrl(e.target.value)}
                  placeholder="例如 https://api.openai.com/v1 或 http://127.0.0.1:8000/v1 或 Azure /audio/transcriptions"
                  autoComplete="off"
                />
              </label>
              <label className="field">
                <span className="field-label">语音模型名称</span>
                <input
                  value={voiceApiModel}
                  onChange={(e) => setVoiceApiModel(e.target.value)}
                  placeholder="whisper-1 / gpt-4o-mini-transcribe / SenseVoiceSmall"
                  autoComplete="off"
                />
              </label>
              <label className="field">
                <span className="field-label">
                  专用语音 API Key（可选）{voiceHasKey ? " · 已配置（留空不改）" : ""}
                </span>
                <input
                  type="password"
                  value={voiceApiKey}
                  onChange={(e) => setVoiceApiKey(e.target.value)}
                  placeholder={voiceHasKey ? "••••••••（输入新密钥以替换）" : "留空则复用主模型 API Key；本地服务可不填"}
                  autoComplete="off"
                />
              </label>
              {voiceIsWin ? (
                <div className="kusto-auth-actions">
                  <button
                    type="button"
                    className="btn"
                    onClick={() => void window.wanwu.voice.openPrivacySettings()}
                  >
                    打开 Windows 语音隐私设置
                  </button>
                  <span className="field-hint">
                    Windows 联机语音识别：{voiceWinrtReady ? "已开启 ✓" : "未开启（开启后免费支持应用内实时流式听写）"}
                  </span>
                </div>
              ) : null}
            </div>
          </details>

          <details className="mail-profile-box">
            <summary>邮件模板默认配置（Sev A/B/C &amp; Convert）</summary>
            <div className="mail-profile-fields">
              <label className="field">
                <span className="field-label">生成邮件草稿后自动启动方式</span>
                <select
                  value={mailAutoOpenMode}
                  onChange={(e) => setMailAutoOpenMode(e.target.value as "mailto" | "outlook" | "off")}
                >
                  <option value="mailto">自动通过 mailto: 启动默认邮件客户端（默认，同时复制富文本）</option>
                  <option value="outlook">自动通过 Outlook 富文本草稿启动（COM / .eml，失败回退 mailto）</option>
                  <option value="off">仅预览，不自动启动</option>
                </select>
              </label>
              <label className="field">
                <span className="field-label">支持工程师姓名（中文模板落款）</span>
                <input
                  value={mailEngineer}
                  onChange={(e) => setMailEngineer(e.target.value)}
                  placeholder="例如 张三 / YourName"
                />
              </label>
              <label className="field">
                <span className="field-label">默认抄送邮箱（自动合并去重）</span>
                <input
                  value={mailDefaultCc}
                  onChange={(e) => setMailDefaultCc(e.target.value)}
                  placeholder="例如 support-team@example.com"
                />
              </label>
              <label className="field">
                <span className="field-label">英文转单邮件签名（Convert 模板）</span>
                <textarea
                  rows={4}
                  value={mailSignature}
                  onChange={(e) => setMailSignature(e.target.value)}
                  placeholder="留空使用默认签名"
                />
              </label>
            </div>
          </details>

          {status ? <p className="settings-status">{status}</p> : null}

          <RulesMemoryPanel open={props.open} />

          <div className="drawer-actions">
            <button type="button" className="btn" onClick={props.onClose}>
              取消
            </button>
            <button type="submit" className="btn primary" disabled={busy}>
              {busy ? "保存中…" : "保存设置"}
            </button>
          </div>
        </form>
      </aside>
    </div>
  );
}
