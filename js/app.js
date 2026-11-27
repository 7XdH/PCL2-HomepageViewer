import { PclTheme } from "./theme.js";
import { PclRenderer } from "./renderer.js";
import { PclRuntime } from "./runtime.js";
import { PclShell } from "./shell.js";
import { getProxyUaCandidates } from "./ua.js";
import { createHelpNavigation } from "./app/help-navigation.js";
import { renderPresetList } from "./app/presets.js";
import { createSourceLoader } from "./app/sources.js";
import { createAppearance } from "./app/appearance.js";
import { SOURCE_STATE_PERSIST_LIMIT, assertSourceWithinLimit, PRESET_CACHE_LIMIT } from "./limits.js";
import { LruCache } from "./lru-cache.js";
import { parseRemoteHomeUrl } from "./url.js";
import { announce } from "./shell/helpers.js";
import { classifyRenderError, renderErrorCaption } from "./app/render-error.js";
import { resolveExportSource } from "./app/export-source.js";
import { PRESETS, FALLBACK_XAML } from "./app/preset-catalog.js";
import {
  applySourceState,
  readStoredSourceState,
  saveStoredSourceState,
  serializeSourceState
} from "./app/source-state.js";

const presetCache = new LruCache(PRESET_CACHE_LIMIT);
let renderToken = 0;
let renderAbort = null;
let stageFitFrame = 0;
let lastRenderedContent = "";
let codeDirty = false;
let helpNavigation = null;
let sourceStateWarned = false;

const el = (id) => document.getElementById(id);
const $ = {
  root: el("pclHomeRoot"),
  homeScroll: el("pclHomeScroll"),
  stage: el("stage"),
  stageFrame: el("stageFrame"),
  scaler: el("pclScaler"),
  zoomLabel: el("zoomLabel"),
  sourceLabel: el("sourceLabel"),
  renderStats: el("renderStats"),
  renderIssues: el("renderIssues"),
  runtimePill: el("runtimePill"),
  runtimeText: el("runtimeText"),
  fileInput: el("fileInput"),
  dropzone: el("dropzone"),
  fileMeta: el("fileMeta"),
  urlInput: el("urlInput"),
  uaInput: el("uaInput"),
  codeEditor: el("codeEditor"),
  codeLines: el("codeLines"),
  varChips: el("varChips"),
  presetList: el("presetList"),
  pclPresetList: el("pclPresetList"),
  pclPresetSearch: el("pclPresetSearch"),
  pclPresetCount: el("pclPresetCount"),
  pclPresetEmpty: el("pclPresetEmpty"),
  helpScroll: el("pclHelpScroll"),
  helpRoot: el("pclHelpRoot"),
  eventText: el("eventText"),
  eventCount: el("eventCount"),
  helpBtn: el("helpBtn"),
  renderBtn: el("renderBtn"),
  refreshBtn: el("refreshBtn"),
  fullscreenBtn: el("fullscreenBtn"),
  exportBtn: el("exportBtn"),
  applyCodeBtn: el("applyCodeBtn"),
  urlLoadBtn: el("urlLoadBtn"),
  clearVarsBtn: el("clearVarsBtn"),
  eventLogBtn: el("eventLogBtn"),
  stageEmpty: el("stageEmpty"),
  themeSwitch: el("themeSwitch")
};

const state = {
  mode: "preset",
  preset: "tutorial",
  fileName: "",
  fileContent: "",
  url: "",
  urlContent: "",
  baseUrl: "",
  ua: "",
  code: ""
};

const theme = new PclTheme();

const shell = new PclShell({
  onLaunch: (version) => runtime.raise([{ type: "启动游戏", data: version }])
});
shell.onReopen = () => scheduleFitStage();

const runtime = new PclRuntime({
  shell,
  onRefresh: () => renderCurrent({ reason: "event" }),
  onSettingChange: (key, value) => handleSettingChange(key, value),
  onOpenHelp: (address) => helpNavigation?.openRemoteHelp(address)
});
shell.onAccountChange = (user) => runtime.setUser(user);
// Placeholders are expanded while parsing, so switching the instance has to
// re-run the cached source for {version}/{name}/{fabric} to follow it. PCL gets
// the same effect by leaving the launch page and coming back; here the content
// is already in memory, so it stays a local re-render with no network traffic.
shell.onVersionChange = () => renderCurrent({ reason: "version" });
theme.setHue(Number(runtime.settings.UiLauncherHue));

const renderer = new PclRenderer({
  root: $.root,
  runtime,
  getProxyUa: () => state.ua,
  getProxyUas: () => getProxyUaCandidates(state.ua)
});

const helpRenderer = new PclRenderer({
  root: $.helpRoot,
  runtime,
  getProxyUa: () => state.ua,
  getProxyUas: () => getProxyUaCandidates(state.ua)
});

const sources = createSourceLoader({
  state,
  PRESETS,
  presetCache,
  FALLBACK_XAML,
  getCode: () => $.codeEditor?.value ?? state.code,
  getRuntimeContext: () => runtime.context
});

helpNavigation = createHelpNavigation({
  shell,
  helpRenderer,
  helpRoot: $.helpRoot,
  helpScroll: $.helpScroll,
  resolveRemoteUrl: sources.resolveRemoteUrl,
  fetchRemoteText: sources.fetchRemoteText,
  fetchRemoteXaml: sources.fetchRemoteXaml
});

shell.onSubpageBack = () => helpNavigation?.goBackHelp();
shell.onSubpageDismiss = () => helpNavigation?.resetHelpState();

function setRuntime(text, mode = "ready") {
  $.runtimeText.textContent = text;
  $.runtimePill.classList.toggle("is-busy", mode === "busy");
  $.runtimePill.classList.toggle("is-error", mode === "error");
}

// 画布本身就是一段会整体替换的文档树，渲染期间标 aria-busy 让读屏先别读
// 半成品；结论再播报一次。播报节点和「清空再写入」的重播技巧都在
// js/shell/helpers.js，全页只有一个 polite 区域。
function announceRender(message) {
  announce(message);
}

function setCanvasBusy(busy) {
  $.root?.setAttribute("aria-busy", String(Boolean(busy)));
}

function handleSettingChange(key, value) {
  if (key === "UiLauncherHue") {
    theme.setHue(Number(value));
    return;
  }
  if (key === "__variables") {
    updateVariables(value);
  }
}

function updateVariables(variables) {
  const entries = Object.entries(variables || {});
  if (!$.varChips) return;
  $.varChips.replaceChildren();
  if (!entries.length) {
    const empty = document.createElement("span");
    empty.className = "var-chips__empty";
    empty.innerHTML = "暂无变量 · 使用 <code>修改变量</code> 事件后出现";
    $.varChips.append(empty);
    return;
  }
  for (const [name, value] of entries.slice(0, 24)) {
    const chip = document.createElement("span");
    chip.className = "var-chip";
    const strong = document.createElement("strong");
    strong.textContent = name;
    const text = document.createElement("span");
    text.textContent = value === "" ? "（空）" : value;
    text.title = `${name} = ${value}`;
    chip.append(strong, text);
    $.varChips.append(chip);
  }
  if (entries.length > 24) {
    const more = document.createElement("span");
    more.className = "var-chips__empty";
    more.textContent = `另有 ${entries.length - 24} 个变量未显示`;
    $.varChips.append(more);
  }
}

// Roving tabindex: the tablist is one Tab stop and arrows move within it, which
// is what the WAI-ARIA tabs pattern asks for. Without it every tab is its own
// stop and screen readers cannot tell the group apart.
function setActiveTab(tab, { focus = false } = {}) {
  for (const button of document.querySelectorAll(".source-tab")) {
    const active = button.dataset.tab === tab;
    button.classList.toggle("is-active", active);
    button.setAttribute("aria-selected", String(active));
    button.tabIndex = active ? 0 : -1;
    if (active && focus) button.focus();
  }
  for (const pane of document.querySelectorAll(".source-pane")) {
    const active = pane.dataset.pane === tab;
    // hidden="until-found" keeps inactive panels in the browser's find-in-page
    // index, so ⌘F can still reach text the current tab does not show.
    if (active) pane.removeAttribute("hidden");
    else pane.setAttribute("hidden", "until-found");
    pane.classList.toggle("is-active", active);
  }
  if (tab === "code" && !codeDirty) syncEditor(lastRenderedContent);
}

// Find-in-page can reveal a panel that was hidden="until-found". When it does,
// the browser fires beforematch on that panel, and the tab state has to follow
// or the visible panel would disagree with the selected tab.
function bindPaneReveal() {
  for (const pane of document.querySelectorAll(".source-pane")) {
    pane.addEventListener("beforematch", () => {
      setActiveTab(pane.dataset.pane, { focus: true });
    });
  }
}

// Arrow keys walk the tablist in DOM order and wrap around, so the last tab can
// reach the first without a second key sequence. Home/End jump to the ends.
function bindTabKeyboard() {
  const tabs = [...document.querySelectorAll(".source-tab")];
  if (!tabs.length) return;
  for (const [index, button] of tabs.entries()) {
    button.addEventListener("keydown", (event) => {
      const key = event.key;
      let next = -1;
      if (key === "ArrowRight" || key === "ArrowDown") next = (index + 1) % tabs.length;
      else if (key === "ArrowLeft" || key === "ArrowUp") next = (index - 1 + tabs.length) % tabs.length;
      else if (key === "Home") next = 0;
      else if (key === "End") next = tabs.length - 1;
      if (next < 0) return;
      event.preventDefault();
      setActiveTab(tabs[next].dataset.tab, { focus: true });
    });
  }
}

// The active preset used to be a class alone, so a screen reader user could not
// tell which one produced the current canvas. aria-current announces it, and it
// is reapplied after every filter render because the list is rebuilt wholesale.
function setPresetActive(id) {
  for (const button of document.querySelectorAll("#presetList [data-preset], #pclPresetList [data-preset]")) {
    const active = id != null && button.dataset.preset === id;
    button.classList.toggle("is-active", active);
    if (active) button.setAttribute("aria-current", "true");
    else button.removeAttribute("aria-current");
  }
}

function renderPclPresets(filter = "") {
  renderPresetList({
    list: $.pclPresetList,
    count: $.pclPresetCount,
    empty: $.pclPresetEmpty,
    filter
  });
  setPresetActive(state.mode === "preset" ? state.preset : null);
}

function updateLineNumbers() {
  if (!$.codeEditor || !$.codeLines) return;
  const count = Math.max(1, $.codeEditor.value.split("\n").length);
  if ($.codeLines.dataset.count !== String(count)) {
    $.codeLines.dataset.count = String(count);
    $.codeLines.textContent = Array.from({ length: count }, (_, index) => index + 1).join("\n");
  }
  $.codeLines.scrollTop = $.codeEditor.scrollTop;
}

function syncEditor(content) {
  if (!$.codeEditor) return;
  if ($.codeEditor.value !== content) $.codeEditor.value = content;
  updateLineNumbers();
}

function updateFileMeta() {
  if (state.mode === "file" && state.fileName) {
    $.dropzone?.classList.add("has-file");
    const size = new Blob([state.fileContent]).size;
    $.fileMeta.textContent = `${state.fileName} · ${size >= 1024 ? `${(size / 1024).toFixed(1)} KB` : `${size} B`}`;
  } else if (state.mode === "url" && state.url) {
    $.fileMeta.textContent = `联网来源 · ${state.url.replace(/^https?:\/\//, "").slice(0, 46)}`;
  } else if (state.mode === "preset") {
    const preset = PRESETS[state.preset];
    $.fileMeta.textContent = `${preset?.url ? "在线预设" : "预设"} · ${preset?.title || "未知"}`;
  } else {
    $.fileMeta.textContent = "尚未选择文件";
  }
}

let lastRenderIssues = [];

function updateRenderIssues(issues) {
  lastRenderIssues = issues;
  const button = $.renderIssues;
  if (!button) return;
  const fatal = issues.filter((issue) => issue.severity === "error");
  if (!issues.length) {
    button.hidden = true;
    button.textContent = "";
    button.removeAttribute("title");
    return;
  }
  button.hidden = false;
  // PCL aborts the whole document on the first unknown member, so report how
  // many of them would break the real launcher, not just how many exist.
  button.textContent = fatal.length
    ? `${fatal.length} 处在 PCL 中会加载失败`
    : `${issues.length} 处属性可能不被 PCL 识别`;
  button.title = issues.map((issue) => issue.message).join("\n");
}

function showRenderIssues() {
  if (!lastRenderIssues.length) return;
  const fatal = lastRenderIssues.filter((issue) => issue.severity === "error");
  const heading = fatal.length
    ? "以下属性在 PCL 中会导致主页加载失败（预览器仍会渲染）："
    : "以下属性可能不会被 PCL 识别（预览器仍会渲染）：";
  const lines = lastRenderIssues.map((issue) => `· ${issue.message}`);
  const hint = fatal.length
    ? "PCL 的原始提示是「加载主页失败 / 主页内容编写有误，请根据下列错误信息进行检查」，修好后再导入即可。"
    : "预览器按浏览器规则渲染，PCL 可能会忽略这些属性。";
  shell.showModal({
    title: "兼容性警告",
    caption: [heading, "", ...lines, "", hint].join("\n"),
    buttons: ["确定"],
    warn: Boolean(fatal.length)
  });
}

function saveSourceState(content) {
  const serialized = serializeSourceState(state, content);
  if (serialized.length < SOURCE_STATE_PERSIST_LIMIT) {
    saveStoredSourceState(serialized);
  } else if (!sourceStateWarned) {
    sourceStateWarned = true;
    shell.showHint("主页内容超过约 500 KB，刷新后不会自动恢复；请使用“导出”保存。", "Yellow");
  }
}

function restoreSourceState() {
  // home.html restores from the same key, so the parsing rules (and the UA
  // sanitising) live in js/app/source-state.js instead of being duplicated.
  const saved = readStoredSourceState(PRESETS);
  if (!applySourceState(state, saved)) return false;
  if (saved.mode !== "preset") {
    lastRenderedContent = saved.content;
    if (saved.mode === "code") syncEditor(saved.content);
  }
  return true;
}

async function applyFile(file) {
  if (!file) return;
  let content;
  try {
    content = await sources.readFileAsXaml(file);
  } catch (error) {
    shell.showModal({
      title: "无法打开文件",
      caption: String(error?.message || error),
      buttons: ["确定"],
      warn: true
    });
    return;
  }
  state.mode = "file";
  state.fileName = file.name || "Custom.xaml";
  state.fileContent = content;
  codeDirty = false;
  updateFileMeta();
  setActiveTab("file");
  setPresetActive(null);
  syncEditor(content);
  await renderCurrent({ reason: "file" });
}

async function renderCurrent({ reason = "manual", forceRemote = false } = {}) {
  const token = ++renderToken;
  renderAbort?.abort();
  const controller = new AbortController();
  renderAbort = controller;
  const activePreset = state.mode === "preset" ? PRESETS[state.preset] : null;
  const remotePreset = Boolean(activePreset?.url);
  setRuntime(reason === "initial" ? "正在加载" : "正在渲染", "busy");
  setCanvasBusy(true);
  $.renderBtn.disabled = true;
  const network =
    (state.mode === "url" && (!state.urlContent || forceRemote)) ||
    (remotePreset && (forceRemote || !presetCache.has(state.preset)));
  if (network) {
    shell.setLoading(true, remotePreset ? `正在拉取 PCL2 预设「${activePreset.title}」…` : "正在拉取联网主页…");
  } else {
    shell.setLoading(false, "");
  }

  try {
    const content = await sources.resolveCurrentContent({ forceRemote, signal: controller.signal });
    if (token !== renderToken) return false;
    assertSourceWithinLimit(content, sources.sourceLabel());
    const result = renderer.render(content, { baseUrl: state.baseUrl });
    if (token !== renderToken) return false;

    lastRenderedContent = content;
    codeDirty = false;
    syncEditor(content);
    state.code = state.mode === "code" ? content : state.code;
    $.sourceLabel.textContent = sources.sourceLabel();
    $.renderStats.textContent = `${result.controls} 个控件 · ${result.duration} ms${result.warnings.length ? ` · ${result.warnings.length} 个警告` : ""}`;
    $.renderStats.title = result.warnings.length ? result.warnings.join("\n") : "";
    updateRenderIssues(result.issues || []);
    setRuntime("渲染就绪", "ready");
    setCanvasBusy(false);
    announceRender(
      `已渲染 ${result.controls} 个控件，用时 ${result.duration} 毫秒${result.warnings.length ? `，${result.warnings.length} 个警告` : ""}`
    );
    setPresetActive(state.mode === "preset" ? state.preset : null);
    updateFileMeta();
    saveSourceState(content);
    fitStage();
    return true;
  } catch (error) {
    if (token !== renderToken || error.name === "AbortError") return false;
    setRuntime("渲染失败", "error");
    setCanvasBusy(false);
    $.renderStats.textContent = "渲染失败";
    $.renderStats.title = error.message || String(error);
    announceRender(`渲染失败：${error.message || String(error)}`);
    updateRenderIssues([]);
    shell.setLoading(false);
    // Classification lives in its own module so it can be unit-tested without a
    // browser; see js/app/render-error.js for why matching on message text was
    // not enough.
    const classification = classifyRenderError(error, state);
    shell
      .showModal({
        title: classification.title,
        caption: renderErrorCaption(error, classification),
        buttons: classification.retryable ? ["重试", "取消"] : ["确定"],
        warn: true
      })
      .then((choice) => {
        // "重试" must bypass the preset cache, otherwise a failed preset would
        // replay the same empty/partial entry.
        if (classification.retryable && choice === 0) renderCurrent({ forceRemote: true });
      });
    return false;
  } finally {
    if (renderAbort === controller) {
      renderAbort = null;
      shell.setLoading(false);
      $.renderBtn.disabled = false;
    }
  }
}

function scheduleFitStage() {
  if (stageFitFrame) return;
  stageFitFrame = window.requestAnimationFrame(() => {
    stageFitFrame = 0;
    fitStage();
  });
}

function fitStage() {
  const frame = $.stageFrame;
  if (!frame) return;
  if (frame.clientWidth <= 0 || frame.clientHeight <= 0) return;

  // .stage__frame 的 padding 与这里保持一致：左右各 36px、上方 16px、下方 88px
  //（100% 缩放下的阴影扩散量）。阴影随 transform 缩放，所以 padding 也用
  // --pcl-scale 计算，避免窄屏或矮窗口把阴影裁在 frame 边缘。
  const shadowX = 36;
  const shadowTop = 16;
  const shadowBottom = 88;
  const gutter = 4;
  const caption = frame.querySelector(".stage__caption");
  const captionStyle = caption ? window.getComputedStyle(caption) : null;
  const captionBlock =
    caption && captionStyle?.display !== "none"
      ? caption.getBoundingClientRect().height + (parseFloat(captionStyle.marginTop) || 0)
      : 0;
  const mobile = window.innerWidth <= 820;
  // 移动端保持可读的最小缩放，并让 .stage__frame 横向滚动；不再把
  // 850×500 的 PCL 窗口压到 20% 左右。
  const minScale = mobile ? 0.55 : 0.5;
  const maxScale = 1.35;

  let scale = Math.min(
    maxScale,
    Math.max(1, frame.clientWidth - gutter) / (850 + shadowX * 2),
    Math.max(1, frame.clientHeight - captionBlock - gutter) / (500 + shadowTop + shadowBottom)
  );
  if (scale < minScale) scale = minScale;
  scale = Math.max(minScale, Math.floor(scale * 1000) / 1000);
  document.documentElement.style.setProperty("--pcl-scale", String(scale));
  if ($.zoomLabel) $.zoomLabel.textContent = `${Math.round(scale * 100)}%`;

  const scaler = $.scaler;
  const pannable = Boolean(mobile && scaler && scaler.scrollWidth > frame.clientWidth);
  if ($.stage) $.stage.classList.toggle("is-pannable", pannable);
}

async function loadPresetAndRender(id) {
  const preset = PRESETS[id];
  if (!preset) return;
  state.mode = "preset";
  state.preset = id;
  codeDirty = false;
  setPresetActive(id);
  if (preset.url) {
    $.urlInput.value = preset.url;
    setActiveTab("url");
  } else {
    setActiveTab("file");
  }
  updateFileMeta();
  await renderCurrent({ reason: "preset" });
}

async function loadUrlAndRender() {
  const parsed = parseRemoteHomeUrl($.urlInput.value);
  if (!parsed.ok) {
    shell.showModal({
      title: "网址无效",
      caption: parsed.reason,
      buttons: ["确定"],
      warn: true
    });
    return;
  }
  const url = parsed.url;
  const ua = $.uaInput.value.trim();
  if (ua.length > 512 || (ua && !/^[\x20-\x7E]+$/.test(ua))) {
    shell.showModal({
      title: "UA 无效",
      caption:
        "User-Agent 必须是 1–512 个可打印 ASCII 字符，不能包含换行或控制字符。留空则使用默认值 PCL2-Homepage-Viewer。",
      buttons: ["确定"],
      warn: true
    });
    return;
  }
  state.mode = "url";
  state.url = url;
  state.ua = ua;
  state.urlContent = "";
  state.baseUrl = "";
  codeDirty = false;
  setPresetActive(null);
  setActiveTab("url");
  updateFileMeta();
  await renderCurrent({ reason: "url", forceRemote: true });
  $.urlInput.value = state.url;
  $.uaInput.value = state.ua;
}

async function applyCodeAndRender() {
  state.mode = "code";
  state.code = $.codeEditor.value;
  setPresetActive(null);
  setActiveTab("code");
  await renderCurrent({ reason: "code" });
}

function exportCurrent() {
  // Export what the current source holds, not what the preview last rendered:
  // editing the code pane without pressing「渲染」used to export the old file.
  const { content, fileName, dirty } = resolveExportSource(state, {
    editorText: $.codeEditor.value,
    lastRendered: lastRenderedContent,
    presetTitle: PRESETS[state.preset]?.title || "",
    fallback: FALLBACK_XAML
  });
  const blob = new Blob([content], { type: "application/xml;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = fileName;
  document.body.append(link);
  link.click();
  link.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 2000);
  shell.showHint(dirty ? `已导出未渲染的编辑内容：${fileName}` : `已导出：${fileName}`, "Green");
}

async function showHelp() {
  if (shell.windowEl.classList.contains("is-closed")) shell.reopenWindow();
  if (shell.windowEl.classList.contains("is-minimized")) shell.toggleMinimized(false);
  const choice = await shell.showModal({
    title: "使用说明",
    caption:
      "原作者：龙腾猫跃 · 赞助链接：https://meloong.com/afd/a/LTCat\n\n" +
      "Plain Craft Launcher (PCL) Homepage Viewer 是第三方独立作品，在浏览器中复刻 PCL 2 的自定义主页（Custom.xaml）外观与事件，与 PCL 官方无关。\n\n" +
      "1. 在左侧选择本地文件、联网地址、源码，或点击快速预设。\n" +
      "2. 渲染时会解析 PCL 的 WPF XAML 方言，支持 MyCard、MyHint、MyButton、MyTextButton、MyIconButton、MyIconTextButton、MyListItem、MyImage，以及 StackPanel、Grid、UniformGrid、GroupBox、Border、TextBlock、Path 等常用 WPF 控件。\n" +
      "3. 自定义事件会进入事件引擎：打开网页、弹出窗口、弹出提示、复制文本、刷新主页、修改变量、切换页面等均可工作。修改设置与变量会保存在 localStorage 中，并参与 {variable:...} 与 {setup:...} 替换；同时支持 PCL 版本、路径、日期、实例和加载器标记。\n\n" +
      "浏览器限制：打开文件／执行命令、启动游戏、加入房间、导入整合包等操作不会真正执行，渲染器会显示与 PCL 一致的提示或弹窗。\n\n" +
      "快捷键：Ctrl + Enter 渲染，Ctrl + O 打开文件。联网加载建议通过 node server.js 启动本地代理。",
    buttons: ["打开 PCL 仓库", "知道了"]
  });
  if (choice === 0) shell.openUrl("https://github.com/Meloong-Git/PCL");
}

async function showEventLog() {
  if (shell.windowEl.classList.contains("is-closed")) shell.reopenWindow();
  if (shell.windowEl.classList.contains("is-minimized")) shell.toggleMinimized(false);
  const choice = await shell.showModal({
    title: "事件日志",
    caption: shell.formatEventLog(),
    buttons: ["清空", "关闭"]
  });
  if (choice === 0) {
    shell.events.length = 0;
    $.eventCount.textContent = "0";
    $.eventText.textContent = "事件日志已清空。";
    $.eventText.dataset.status = "idle";
  }
}

function toggleFullscreen() {
  if (document.fullscreenElement) {
    document.exitFullscreen?.();
    return;
  }
  $.stage.requestFullscreen?.().catch(() => {
    shell.showHint("当前浏览器不支持全屏预览。", "Red");
  });
}

function bindUi() {
  createAppearance({ group: $.themeSwitch });

  for (const button of document.querySelectorAll(".source-tab")) {
    button.addEventListener("click", () => setActiveTab(button.dataset.tab));
  }
  bindTabKeyboard();
  bindPaneReveal();

  $.dropzone?.addEventListener("click", () => $.fileInput.click());
  $.fileInput?.addEventListener("change", () => {
    const file = $.fileInput.files?.[0];
    if (file) applyFile(file);
    $.fileInput.value = "";
  });

  $.urlLoadBtn?.addEventListener("click", () => loadUrlAndRender());
  $.urlInput?.addEventListener("keydown", (event) => {
    if (event.key === "Enter") {
      event.preventDefault();
      loadUrlAndRender();
    }
  });
  $.uaInput?.addEventListener("keydown", (event) => {
    if (event.key === "Enter") {
      event.preventDefault();
      loadUrlAndRender();
    }
  });
  for (const button of document.querySelectorAll("[data-fill-url]")) {
    button.addEventListener("click", () => {
      $.urlInput.value = button.dataset.fillUrl;
      loadUrlAndRender();
    });
  }

  $.codeEditor?.addEventListener("input", () => {
    codeDirty = true;
    state.code = $.codeEditor.value;
    updateLineNumbers();
  });
  $.codeEditor?.addEventListener("scroll", updateLineNumbers, { passive: true });
  $.codeEditor?.addEventListener("keydown", (event) => {
    if (event.key === "Tab") {
      event.preventDefault();
      const start = $.codeEditor.selectionStart;
      const end = $.codeEditor.selectionEnd;
      const value = $.codeEditor.value;
      $.codeEditor.value = `${value.slice(0, start)}  ${value.slice(end)}`;
      $.codeEditor.selectionStart = $.codeEditor.selectionEnd = start + 2;
      codeDirty = true;
      updateLineNumbers();
    }
  });
  $.applyCodeBtn?.addEventListener("click", () => applyCodeAndRender());

  for (const button of $.presetList?.querySelectorAll("[data-preset]") || []) {
    button.addEventListener("click", () => loadPresetAndRender(button.dataset.preset));
  }
  $.pclPresetSearch?.addEventListener("input", () => renderPclPresets($.pclPresetSearch.value));
  $.pclPresetList?.addEventListener("click", (event) => {
    const button = event.target.closest?.("[data-preset]");
    if (button) loadPresetAndRender(button.dataset.preset);
  });

  $.renderBtn?.addEventListener("click", () => renderCurrent({ reason: "manual" }));
  $.refreshBtn?.addEventListener("click", () => renderCurrent({ reason: "refresh", forceRemote: true }));
  $.fullscreenBtn?.addEventListener("click", toggleFullscreen);
  $.renderIssues?.addEventListener("click", showRenderIssues);
  $.exportBtn?.addEventListener("click", exportCurrent);
  $.helpBtn?.addEventListener("click", showHelp);
  $.eventLogBtn?.addEventListener("click", showEventLog);
  $.clearVarsBtn?.addEventListener("click", () => {
    runtime.clearVariables();
    updateVariables(runtime.variables);
    shell.showHint("已清空自定义变量", "Green");
  });

  document.addEventListener("keydown", (event) => {
    if (!shell.modalLayer.hidden) return;
    if (event.key === "Escape" && shell.isHelpPageOpen() && shell.modalLayer.hidden) {
      event.preventDefault();
      helpNavigation?.goBackHelp();
      return;
    }
    if ((event.ctrlKey || event.metaKey) && event.key === "Enter") {
      event.preventDefault();
      if (document.activeElement === $.codeEditor || !document.querySelector('[data-pane="code"]')?.hidden) {
        applyCodeAndRender();
      } else {
        renderCurrent({ reason: "manual" });
      }
    }
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "o") {
      event.preventDefault();
      $.fileInput.click();
    }
  });

  document.addEventListener("fullscreenchange", () => window.setTimeout(scheduleFitStage, 80));

  let dragDepth = 0;
  const hasFiles = (event) => Array.from(event.dataTransfer?.types || []).includes("Files");
  document.addEventListener("dragenter", (event) => {
    if (!hasFiles(event)) return;
    event.preventDefault();
    dragDepth += 1;
    document.body.classList.add("is-dragging-file");
  });
  document.addEventListener("dragover", (event) => {
    if (!hasFiles(event)) return;
    event.preventDefault();
    if (event.dataTransfer) event.dataTransfer.dropEffect = "copy";
  });
  document.addEventListener("dragleave", () => {
    if (dragDepth <= 0) return;
    dragDepth -= 1;
    if (!dragDepth) document.body.classList.remove("is-dragging-file");
  });
  document.addEventListener("drop", (event) => {
    if (!hasFiles(event)) return;
    event.preventDefault();
    dragDepth = 0;
    document.body.classList.remove("is-dragging-file");
    const file = event.dataTransfer?.files?.[0];
    if (file) applyFile(file);
  });
  document.addEventListener("dragend", () => {
    dragDepth = 0;
    document.body.classList.remove("is-dragging-file");
    $.dropzone?.classList.remove("is-dragover");
  });
  window.addEventListener("blur", () => {
    dragDepth = 0;
    document.body.classList.remove("is-dragging-file");
    $.dropzone?.classList.remove("is-dragover");
  });

  $.dropzone?.addEventListener("dragover", (event) => {
    event.preventDefault();
    $.dropzone.classList.add("is-dragover");
  });
  $.dropzone?.addEventListener("dragleave", () => $.dropzone.classList.remove("is-dragover"));
  $.dropzone?.addEventListener("drop", (event) => {
    event.preventDefault();
    event.stopPropagation();
    dragDepth = 0;
    document.body.classList.remove("is-dragging-file");
    $.dropzone.classList.remove("is-dragover");
    const file = event.dataTransfer?.files?.[0];
    if (file) applyFile(file);
  });
}

async function init() {
  window.__PCL_RENDERER__ = { renderer, runtime, shell, theme, renderCurrent, state, ready: false };
  updateVariables(runtime.variables);

  const restored = restoreSourceState();
  if (!restored || !PRESETS[state.preset]) {
    state.mode = "preset";
    state.preset = "tutorial";
  }

  if (state.mode === "url") {
    $.urlInput.value = state.url;
    setActiveTab("url");
  } else if (state.mode === "code") {
    syncEditor(state.code);
    setActiveTab("code");
  } else {
    setActiveTab("file");
  }
  $.uaInput.value = state.ua;
  renderPclPresets();
  setPresetActive(state.mode === "preset" ? state.preset : null);
  updateFileMeta();
  bindUi();

  await renderCurrent({ reason: "initial" });
  window.__PCL_RENDERER__.ready = true;
  scheduleFitStage();

  if ("ResizeObserver" in window) {
    const observer = new ResizeObserver(() => scheduleFitStage());
    observer.observe($.stageFrame);
  }
  window.addEventListener("resize", scheduleFitStage, { passive: true });
  document.fonts?.ready?.then(() => scheduleFitStage()).catch(() => {});

  if (location.protocol === "file:") {
    shell.showHint("file:// 模式下联网代理不可用；如需完整功能，请运行 node server.js。", "Blue");
  }
}

init().catch((error) => {
  console.error(error);
  // js/boot.js watches this before hiding the startup fallback. Without it the
  // fallback disappears as soon as __PCL_RENDERER__ exists (assigned at the top
  // of init()), even though the first render never happened.
  window.__PCL_BOOT_ERROR__ = String(error?.message || error);
  setRuntime("初始化失败", "error");
  shell.showModal({
    title: "初始化失败",
    caption: String(error?.message || error),
    buttons: ["确定"],
    warn: true
  });
});
