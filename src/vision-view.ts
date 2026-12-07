import {
  FileSystemAdapter,
  ItemView,
  MarkdownRenderer,
  MarkdownView,
  Notice,
  TFile,
  WorkspaceLeaf,
} from "obsidian";
import * as os from "os";
import * as path from "path";
import type LocalVLMVisionPlugin from "./main";
import { findAgyBinary, runAgyVision, runAppleVisionOCR } from "./local-engines";
import {
  MacImageEntry,
  MacSearchScope,
  readMacImageForBrowser,
  searchMacImages,
} from "./mac-search";
import type { VisionEngine } from "./settings";
import { fetchModels, resizeImageBufferToDataUrl, streamVisionCompletion } from "./vlm-client";

export const VIEW_TYPE_VLM_VISION = "vlm-vision-view";

const VAULT_IMAGE_EXTS = new Set(["png", "jpg", "jpeg", "webp", "gif", "bmp", "svg"]);

type SourceMode = "vault" | "mac";

type SelectedSource =
  | { kind: "vault"; file: TFile }
  | { kind: "mac"; entry: MacImageEntry };

function guessMime(ext: string): string {
  switch (ext.toLowerCase()) {
    case "png":
      return "image/png";
    case "webp":
      return "image/webp";
    case "gif":
      return "image/gif";
    case "bmp":
      return "image/bmp";
    default:
      return "image/jpeg";
  }
}

function shortenHome(dirPath: string): string {
  const home = os.homedir();
  return dirPath.startsWith(home) ? "~" + dirPath.slice(home.length) : dirPath;
}

export class VLMVisionView extends ItemView {
  plugin: LocalVLMVisionPlugin;

  private selected: SelectedSource | null = null;
  private previewBlobUrl: string | null = null;
  private sourceMode: SourceMode = "vault";
  private macScope: MacSearchScope = "all";
  private macResults: MacImageEntry[] = [];
  private searchDebounce: number | null = null;
  private forcedLayout: "auto" | "wide" | "compact" = "auto";
  private resizeObserver: ResizeObserver | null = null;

  private lastOutput = "";
  private lastPrompt = "";
  private abortController: AbortController | null = null;

  private rootEl!: HTMLElement;
  private healthEl!: HTMLElement;
  private engineSelectEl!: HTMLSelectElement;
  private modelSelectEl!: HTMLSelectElement;
  private vaultTabBtn!: HTMLButtonElement;
  private macTabBtn!: HTMLButtonElement;
  private macScopeRow!: HTMLElement;
  private scopeButtons = new Map<MacSearchScope, HTMLButtonElement>();
  private searchInputEl!: HTMLInputElement;
  private imageListEl!: HTMLElement;
  private previewImgEl!: HTMLImageElement;
  private previewEmptyEl!: HTMLElement;
  private metaEl!: HTMLElement;
  private customPromptEl!: HTMLInputElement;
  private statusEl!: HTMLElement;
  private outputEl!: HTMLElement;
  private stopBtnEl!: HTMLButtonElement;
  private layoutToggleBtn!: HTMLButtonElement;

  constructor(leaf: WorkspaceLeaf, plugin: LocalVLMVisionPlugin) {
    super(leaf);
    this.plugin = plugin;
  }

  getViewType(): string {
    return VIEW_TYPE_VLM_VISION;
  }

  getDisplayText(): string {
    return "Local VLM Vision";
  }

  getIcon(): string {
    return "eye";
  }

  async onOpen(): Promise<void> {
    const root = this.contentEl;
    root.empty();
    root.addClass("vlm-vision-root");
    this.rootEl = root;

    // ---- Header Bar: Health + Model + Placement / Layout Switcher ----
    const headerBar = root.createDiv({ cls: "vlm-header-bar" });

    const leftMeta = headerBar.createDiv({ cls: "vlm-header-left" });
    this.healthEl = leftMeta.createSpan({ cls: "vlm-health", text: "檢查連線中..." });

    const modelWrap = leftMeta.createDiv({ cls: "vlm-model-row" });
    this.engineSelectEl = modelWrap.createEl("select", { cls: "vlm-model-select" });
    this.engineSelectEl.createEl("option", { value: "agy", text: "⚡ Antigravity Vision (agy)" });
    this.engineSelectEl.createEl("option", { value: "apple-ocr", text: "🍎 Apple 離線 OCR" });
    this.engineSelectEl.createEl("option", { value: "openai", text: "🔌 本地 VLM Server" });
    this.engineSelectEl.value = this.plugin.settings.engine;
    this.engineSelectEl.addEventListener("change", async () => {
      this.plugin.settings.engine = this.engineSelectEl.value as VisionEngine;
      await this.plugin.saveSettings();
      void this.refreshHealth();
    });

    this.modelSelectEl = modelWrap.createEl("select", { cls: "vlm-model-select" });
    this.modelSelectEl.addEventListener("change", async () => {
      this.plugin.settings.model = this.modelSelectEl.value;
      await this.plugin.saveSettings();
    });
    const refreshBtn = modelWrap.createEl("button", { text: "↻", cls: "vlm-icon-btn" });
    refreshBtn.title = "重新檢查本地伺服器同模型清單";
    refreshBtn.addEventListener("click", () => void this.refreshHealth());

    const layoutRow = headerBar.createDiv({ cls: "vlm-layout-row" });
    const tabBtn = layoutRow.createEl("button", { text: "◫ 主分頁", cls: "vlm-chip-btn" });
    tabBtn.title = "喺主視窗大畫面打開（寬螢幕三欄）";
    tabBtn.addEventListener("click", () => void this.plugin.moveOrOpenView("tab", this));

    const sideBtn = layoutRow.createEl("button", { text: "◧ 側邊欄", cls: "vlm-chip-btn" });
    sideBtn.title = "移去右側邊欄";
    sideBtn.addEventListener("click", () => void this.plugin.moveOrOpenView("sidebar", this));

    const winBtn = layoutRow.createEl("button", { text: "❐ 獨立視窗", cls: "vlm-chip-btn" });
    winBtn.title = "彈出獨立視窗顯示";
    winBtn.addEventListener("click", () => void this.plugin.moveOrOpenView("window", this));

    this.layoutToggleBtn = layoutRow.createEl("button", {
      text: "⇄ 寬/窄",
      cls: "vlm-chip-btn",
    });
    this.layoutToggleBtn.title = "手動切換三欄寬螢幕 / 直式單欄版面";
    this.layoutToggleBtn.addEventListener("click", () => this.toggleLayoutMode());

    // ---- Main Responsive Body (1-col compact OR 3-col wide) ----
    const body = root.createDiv({ cls: "vlm-body" });

    // === Column 1: Browser & Mac Spotlight Search ===
    const colBrowser = body.createDiv({ cls: "vlm-col-browser" });

    const sourceTabs = colBrowser.createDiv({ cls: "vlm-source-tabs" });
    this.vaultTabBtn = sourceTabs.createEl("button", {
      text: "📁 Vault 圖片",
      cls: "vlm-tab-btn is-active",
    });
    this.vaultTabBtn.addEventListener("click", () => this.setSourceMode("vault"));

    this.macTabBtn = sourceTabs.createEl("button", {
      text: "🖥️ Mac 全機搜尋",
      cls: "vlm-tab-btn",
    });
    this.macTabBtn.addEventListener("click", () => this.setSourceMode("mac"));

    this.macScopeRow = colBrowser.createDiv({ cls: "vlm-scope-row vlm-hidden" });
    const scopes: Array<{ id: MacSearchScope; label: string }> = [
      { id: "all", label: "全部 Mac" },
      { id: "downloads", label: "Downloads" },
      { id: "desktop", label: "Desktop" },
      { id: "screenshots", label: "截圖" },
    ];
    for (const sc of scopes) {
      const btn = this.macScopeRow.createEl("button", {
        text: sc.label,
        cls: "vlm-scope-chip" + (sc.id === this.macScope ? " is-active" : ""),
      });
      btn.addEventListener("click", () => {
        this.macScope = sc.id;
        for (const [k, b] of this.scopeButtons) {
          b.toggleClass("is-active", k === sc.id);
        }
        void this.runMacSearch();
      });
      this.scopeButtons.set(sc.id, btn);
    }

    const searchRow = colBrowser.createDiv({ cls: "vlm-picker-row" });
    this.searchInputEl = searchRow.createEl("input", {
      type: "text",
      placeholder: "搜尋 Vault 圖片...",
      cls: "vlm-search-input",
    });
    this.searchInputEl.addEventListener("input", () => this.onSearchInput());

    const quickRow = colBrowser.createDiv({ cls: "vlm-picker-row" });
    const pasteBtn = quickRow.createEl("button", {
      text: "📋 貼上剪貼簿",
      cls: "vlm-btn-flex",
    });
    pasteBtn.addEventListener("click", () => void this.pasteFromClipboard());

    const browseFileInput = quickRow.createEl("input", {
      type: "file",
      cls: "vlm-hidden",
    });
    browseFileInput.accept = "image/*,.heic,.heif";
    browseFileInput.addEventListener("change", () => {
      const file = browseFileInput.files?.[0];
      if (file) {
        const fileWithPath = file as File & { path?: string };
        if (fileWithPath.path) {
          void this.selectMacImage({
            path: fileWithPath.path,
            name: path.basename(fileWithPath.path),
            dir: path.dirname(fileWithPath.path),
            ext: path.extname(fileWithPath.path).slice(1).toLowerCase(),
            size: file.size,
            mtimeMs: file.lastModified,
          });
        } else {
          void this.saveDroppedOrPastedImage(file, false);
        }
      }
      browseFileInput.value = "";
    });

    const browseBtn = quickRow.createEl("button", {
      text: "📂 揀 Mac 檔案",
      cls: "vlm-btn-flex",
    });
    browseBtn.addEventListener("click", () => browseFileInput.click());

    this.imageListEl = colBrowser.createDiv({ cls: "vlm-image-list" });

    // === Column 2: High-Res Preview & Controls ===
    const colPreview = body.createDiv({ cls: "vlm-col-preview" });

    const previewBox = colPreview.createDiv({ cls: "vlm-preview-box" });
    this.previewEmptyEl = previewBox.createDiv({
      cls: "vlm-preview-empty",
      text: "喺左邊揀 Vault / Mac 圖片、拖入圖片，或按「貼上剪貼簿」",
    });
    this.previewImgEl = previewBox.createEl("img", { cls: "vlm-preview-img vlm-hidden" });
    this.previewImgEl.addEventListener("click", () => {
      if (this.selected?.kind === "vault") {
        void this.app.workspace.getLeaf(true).openFile(this.selected.file);
      } else if (this.selected?.kind === "mac" && this.previewBlobUrl) {
        window.open(this.previewBlobUrl, "_blank");
      }
    });
    this.metaEl = colPreview.createDiv({ cls: "vlm-meta" });

    previewBox.addEventListener("dragover", (e) => {
      e.preventDefault();
      previewBox.addClass("vlm-dragover");
    });
    previewBox.addEventListener("dragleave", () => previewBox.removeClass("vlm-dragover"));
    previewBox.addEventListener("drop", (e) => {
      e.preventDefault();
      previewBox.removeClass("vlm-dragover");
      const file = e.dataTransfer?.files?.[0];
      if (file && file.type.startsWith("image/")) {
        void this.saveDroppedOrPastedImage(file);
      }
    });

    const actionsRow = colPreview.createDiv({ cls: "vlm-actions-row" });
    const descBtn = actionsRow.createEl("button", { text: "✨ 描述分析", cls: "mod-cta" });
    descBtn.addEventListener("click", () =>
      void this.runAnalysis(this.plugin.settings.defaultPrompt)
    );

    const ocrBtn = actionsRow.createEl("button", { text: "🔤 OCR 抽字" });
    ocrBtn.addEventListener("click", () => void this.runAnalysis(this.plugin.settings.ocrPrompt));

    this.stopBtnEl = actionsRow.createEl("button", { text: "⏹ 停止", cls: "vlm-hidden" });
    this.stopBtnEl.addEventListener("click", () => this.cancelAnalysis());

    const askRow = colPreview.createDiv({ cls: "vlm-ask-row" });
    this.customPromptEl = askRow.createEl("input", {
      type: "text",
      placeholder: "自訂問題（例如：將圖入面個表格轉成 Markdown）",
      cls: "vlm-ask-input",
    });
    this.customPromptEl.addEventListener("keydown", (e) => {
      if (e.key === "Enter" && this.customPromptEl.value.trim()) {
        void this.runAnalysis(this.customPromptEl.value.trim());
      }
    });
    const askBtn = askRow.createEl("button", { text: "問" });
    askBtn.addEventListener("click", () => {
      if (this.customPromptEl.value.trim()) {
        void this.runAnalysis(this.customPromptEl.value.trim());
      }
    });

    // === Column 3: Streaming Markdown Output & Save ===
    const colOutput = body.createDiv({ cls: "vlm-col-output" });

    this.statusEl = colOutput.createDiv({ cls: "vlm-status" });
    this.outputEl = colOutput.createDiv({ cls: "vlm-output markdown-rendered" });

    const saveRow = colOutput.createDiv({ cls: "vlm-save-row" });
    const insertBtn = saveRow.createEl("button", { text: "📝 插入當前筆記" });
    insertBtn.addEventListener("click", () => void this.insertIntoActiveNote());

    const appendBtn = saveRow.createEl("button", { text: "➕ 寫入圖片筆記" });
    appendBtn.addEventListener("click", () => void this.appendToLogNote());

    const copyBtn = saveRow.createEl("button", { text: "📋 複製文字" });
    copyBtn.addEventListener("click", async () => {
      if (!this.lastOutput) return;
      await navigator.clipboard.writeText(this.lastOutput);
      new Notice("已複製分析結果");
    });

    // Auto-switch between compact & 3-column wide layout based on container width
    this.resizeObserver = new ResizeObserver(() => this.applyResponsiveLayout());
    this.resizeObserver.observe(root);
    this.applyResponsiveLayout();

    this.renderImageList();
    void this.refreshHealth();
  }

  async onClose(): Promise<void> {
    this.cancelAnalysis();
    this.resizeObserver?.disconnect();
    this.revokePreviewBlob();
  }

  private revokePreviewBlob(): void {
    if (this.previewBlobUrl) {
      URL.revokeObjectURL(this.previewBlobUrl);
      this.previewBlobUrl = null;
    }
  }

  private applyResponsiveLayout(): void {
    const width = this.rootEl.clientWidth;
    const useWide =
      this.forcedLayout === "wide" || (this.forcedLayout === "auto" && width >= 760);
    this.rootEl.toggleClass("vlm-mode-wide", useWide);
    this.rootEl.toggleClass("vlm-mode-compact", !useWide);
    this.layoutToggleBtn.setText(useWide ? "⇄ 轉單欄" : "⇄ 轉三欄");
  }

  private toggleLayoutMode(): void {
    const currentlyWide = this.rootEl.hasClass("vlm-mode-wide");
    this.forcedLayout = currentlyWide ? "compact" : "wide";
    this.applyResponsiveLayout();
  }

  setSourceMode(mode: SourceMode): void {
    this.sourceMode = mode;
    this.vaultTabBtn.toggleClass("is-active", mode === "vault");
    this.macTabBtn.toggleClass("is-active", mode === "mac");
    this.macScopeRow.toggleClass("vlm-hidden", mode !== "mac");
    this.searchInputEl.placeholder =
      mode === "mac"
        ? "用 Spotlight 搜全機圖片（例：心智圖、IMG、screenshot）..."
        : "搜尋 Vault 圖片...";
    if (mode === "mac") {
      void this.runMacSearch();
    } else {
      this.renderImageList();
    }
  }

  private onSearchInput(): void {
    if (this.sourceMode === "vault") {
      this.renderImageList();
      return;
    }
    if (this.searchDebounce !== null) window.clearTimeout(this.searchDebounce);
    this.searchDebounce = window.setTimeout(() => {
      this.searchDebounce = null;
      void this.runMacSearch();
    }, 250);
  }

  async runMacSearch(): Promise<void> {
    this.imageListEl.empty();
    this.imageListEl.createDiv({ cls: "vlm-empty-list", text: "正在用 Spotlight 搜尋 Mac 圖片..." });
    const query = this.searchInputEl.value.trim();
    this.macResults = await searchMacImages({ query, scope: this.macScope, limit: 80 });
    this.renderImageList();
  }

  async refreshHealth(): Promise<void> {
    const engine = this.plugin.settings.engine;
    this.engineSelectEl.value = engine;
    this.healthEl.removeClass("vlm-online", "vlm-offline");

    if (engine === "agy") {
      this.modelSelectEl.addClass("vlm-hidden");
      const bin = findAgyBinary();
      if (bin) {
        this.healthEl.setText("● 就緒 (Antigravity CLI Vision)");
        this.healthEl.addClass("vlm-online");
      } else {
        this.healthEl.setText("● 未找到 agy CLI");
        this.healthEl.addClass("vlm-offline");
      }
      return;
    }

    if (engine === "apple-ocr") {
      this.modelSelectEl.addClass("vlm-hidden");
      this.healthEl.setText("● 就緒 (Apple Vision 離線 OCR)");
      this.healthEl.addClass("vlm-online");
      return;
    }

    this.modelSelectEl.removeClass("vlm-hidden");
    this.healthEl.setText("檢查中...");
    const res = await fetchModels(this.plugin.settings.baseUrl, this.plugin.settings.apiKey);
    this.modelSelectEl.empty();

    if (res.ok) {
      this.healthEl.setText(`● 在線 (${this.plugin.settings.baseUrl})`);
      this.healthEl.addClass("vlm-online");
      const models = res.models.length > 0 ? res.models : [this.plugin.settings.model];
      for (const m of models) {
        this.modelSelectEl.createEl("option", { value: m, text: m });
      }
      if (models.includes(this.plugin.settings.model)) {
        this.modelSelectEl.value = this.plugin.settings.model;
      } else {
        this.plugin.settings.model = models[0];
        this.modelSelectEl.value = models[0];
        await this.plugin.saveSettings();
      }
    } else {
      this.healthEl.setText(`● 離線 (${res.error ?? "未能連線"})`);
      this.healthEl.addClass("vlm-offline");
      this.modelSelectEl.createEl("option", {
        value: this.plugin.settings.model,
        text: this.plugin.settings.model,
      });
    }
  }

  renderImageList(): void {
    this.imageListEl.empty();

    if (this.sourceMode === "mac") {
      if (this.macResults.length === 0) {
        this.imageListEl.createDiv({ cls: "vlm-empty-list", text: "Mac 上找不到符合嘅圖片" });
        return;
      }
      for (const entry of this.macResults) {
        const isSel =
          this.selected?.kind === "mac" && this.selected.entry.path === entry.path;
        const item = this.imageListEl.createDiv({
          cls: "vlm-image-item" + (isSel ? " is-selected" : ""),
        });
        item.createDiv({ text: entry.name, cls: "vlm-image-name" });
        item.createDiv({
          text: `${shortenHome(entry.dir)} · ${Math.max(1, Math.round(entry.size / 1024))} KB`,
          cls: "vlm-image-sub",
        });
        item.title = entry.path;
        item.addEventListener("click", () => void this.selectMacImage(entry));
      }
      return;
    }

    const query = this.searchInputEl.value.trim().toLowerCase();
    const files = this.app.vault
      .getFiles()
      .filter((f) => VAULT_IMAGE_EXTS.has(f.extension.toLowerCase()))
      .filter((f) => !query || f.path.toLowerCase().includes(query))
      .sort((a, b) => b.stat.mtime - a.stat.mtime)
      .slice(0, 80);

    if (files.length === 0) {
      this.imageListEl.createDiv({ cls: "vlm-empty-list", text: "Vault 入面找不到符合嘅圖片" });
      return;
    }

    for (const file of files) {
      const isSel =
        this.selected?.kind === "vault" && this.selected.file.path === file.path;
      const item = this.imageListEl.createDiv({
        cls: "vlm-image-item" + (isSel ? " is-selected" : ""),
      });
      item.createDiv({ text: file.name, cls: "vlm-image-name" });
      item.createDiv({
        text: `${file.parent?.path || "/"} · ${Math.max(1, Math.round(file.stat.size / 1024))} KB`,
        cls: "vlm-image-sub",
      });
      item.title = file.path;
      item.addEventListener("click", () => this.selectImage(file));
    }
  }

  selectImage(file: TFile, autoAnalyze = false): void {
    this.revokePreviewBlob();
    this.selected = { kind: "vault", file };
    this.previewImgEl.src = this.app.vault.getResourcePath(file);
    this.previewImgEl.removeClass("vlm-hidden");
    this.previewEmptyEl.addClass("vlm-hidden");

    const kb = Math.max(1, Math.round(file.stat.size / 1024));
    this.metaEl.setText(`Vault · ${file.name}  |  ${kb} KB  |  點擊圖片開大圖`);
    this.renderImageList();

    if (autoAnalyze) {
      void this.runAnalysis(this.plugin.settings.defaultPrompt);
    }
  }

  async selectMacImage(entry: MacImageEntry, autoAnalyze = false): Promise<void> {
    this.selected = { kind: "mac", entry };
    this.renderImageList();
    this.metaEl.setText(`載入中：${entry.name}...`);

    try {
      const { buffer, mimeType } = await readMacImageForBrowser(entry.path);
      this.revokePreviewBlob();
      this.previewBlobUrl = URL.createObjectURL(new Blob([buffer], { type: mimeType }));
      this.previewImgEl.src = this.previewBlobUrl;
      this.previewImgEl.removeClass("vlm-hidden");
      this.previewEmptyEl.addClass("vlm-hidden");

      const kb = Math.max(1, Math.round(entry.size / 1024));
      this.metaEl.setText(`Mac · ${shortenHome(entry.dir)}/${entry.name}  |  ${kb} KB`);

      if (autoAnalyze) {
        void this.runAnalysis(this.plugin.settings.defaultPrompt);
      }
    } catch (err) {
      new Notice(`無法讀取圖片：${err instanceof Error ? err.message : String(err)}`);
    }
  }

  async pasteFromClipboard(): Promise<void> {
    try {
      const items = await navigator.clipboard.read();
      for (const item of items) {
        const imgType = item.types.find((t) => t.startsWith("image/"));
        if (imgType) {
          const blob = await item.getType(imgType);
          const ext = imgType.split("/")[1]?.replace("jpeg", "jpg") || "png";
          const file = new File([blob], `clip_${Date.now()}.${ext}`, { type: imgType });
          await this.saveDroppedOrPastedImage(file, true);
          return;
        }
      }
      new Notice("剪貼簿入面目前冇圖片");
    } catch (err) {
      new Notice(`讀取剪貼簿失敗：${err instanceof Error ? err.message : String(err)}`);
    }
  }

  private async ensureAttachmentsFolder(): Promise<string> {
    const folder = this.plugin.settings.attachmentsFolder;
    if (folder && !this.app.vault.getAbstractFileByPath(folder)) {
      await this.app.vault.createFolder(folder);
    }
    return folder;
  }

  private async saveDroppedOrPastedImage(file: File, autoAnalyze = false): Promise<void> {
    const folder = await this.ensureAttachmentsFolder();
    const ext = (file.name.split(".").pop() || "png").toLowerCase();
    const stamp = new Date().toISOString().replace(/[-:T]/g, "").slice(0, 14);
    const filename = `vlm_${stamp}.${ext}`;
    const targetPath = folder ? `${folder}/${filename}` : filename;
    const buf = await file.arrayBuffer();
    const created = await this.app.vault.createBinary(targetPath, buf);
    new Notice(`已儲存圖片：${created.path}`);
    this.selectImage(created, autoAnalyze);
  }

  private async ensureSelectedInVault(): Promise<TFile | null> {
    if (!this.selected) return null;
    if (this.selected.kind === "vault") return this.selected.file;

    // Import external Mac image into Vault attachments folder so ![[filename]] works
    const entry = this.selected.entry;
    const folder = await this.ensureAttachmentsFolder();
    const { buffer, convertedExt } = await readMacImageForBrowser(entry.path);
    const baseName = path.basename(entry.name, path.extname(entry.name)).replace(/[\\/:*?"<>|]/g, "_");
    const stamp = new Date().toISOString().replace(/[-:T]/g, "").slice(0, 14);
    const filename = `${baseName}_${stamp}.${convertedExt}`;
    const targetPath = folder ? `${folder}/${filename}` : filename;
    const created = await this.app.vault.createBinary(targetPath, buffer);
    return created;
  }

  cancelAnalysis(): void {
    if (this.abortController) {
      this.abortController.abort();
      this.abortController = null;
    }
    this.stopBtnEl.addClass("vlm-hidden");
  }

  async runAnalysis(prompt: string): Promise<void> {
    if (!this.selected) {
      new Notice("請先揀一張 Vault / Mac 圖片，或者貼上剪貼簿圖片");
      return;
    }
    this.cancelAnalysis();

    this.lastPrompt = prompt;
    this.lastOutput = "";
    this.outputEl.empty();
    this.stopBtnEl.removeClass("vlm-hidden");
    this.statusEl.setText(`正在壓縮圖片並連線 ${this.plugin.settings.model}...`);

    const controller = new AbortController();
    this.abortController = controller;
    const engine = this.plugin.settings.engine;

    try {
      const renderSourcePath = this.selected.kind === "vault" ? this.selected.file.path : "";
      let absImagePath = "";
      if (this.selected.kind === "vault") {
        const adapter = this.app.vault.adapter;
        if (adapter instanceof FileSystemAdapter) {
          absImagePath = adapter.getFullPath(this.selected.file.path);
        }
      } else {
        absImagePath = this.selected.entry.path;
      }

      let renderTimer: number | null = null;
      const scheduleRender = () => {
        if (renderTimer !== null) return;
        renderTimer = window.setTimeout(() => {
          renderTimer = null;
          this.outputEl.empty();
          void MarkdownRenderer.render(
            this.app,
            this.lastOutput,
            this.outputEl,
            renderSourcePath,
            this
          );
        }, 80);
      };

      let full = "";
      let engineLabel = this.plugin.settings.model;

      if (engine === "apple-ocr") {
        engineLabel = "Apple Vision OCR";
        this.statusEl.setText("正在用 Apple Vision 離線抽字...");
        full = await runAppleVisionOCR({ imagePath: absImagePath, signal: controller.signal });
      } else if (engine === "agy") {
        engineLabel = "Antigravity Vision (agy)";
        this.statusEl.setText("正在用 Antigravity Vision 分析圖片...");
        full = await runAgyVision({
          imagePath: absImagePath,
          prompt,
          signal: controller.signal,
          onToken: (tok) => {
            this.lastOutput += tok;
            scheduleRender();
          },
        });
      } else {
        let buf: ArrayBuffer;
        let mimeType: string;
        let labelName: string;
        let sizeBytes: number;

        if (this.selected.kind === "vault") {
          const f = this.selected.file;
          buf = await this.app.vault.readBinary(f);
          mimeType = guessMime(f.extension);
          labelName = f.name;
          sizeBytes = f.stat.size;
        } else {
          const e = this.selected.entry;
          const loaded = await readMacImageForBrowser(e.path);
          buf = loaded.buffer;
          mimeType = loaded.mimeType;
          labelName = e.name;
          sizeBytes = e.size;
        }

        const { dataUrl, width, height } = await resizeImageBufferToDataUrl(
          buf,
          mimeType,
          this.plugin.settings.maxImagePx
        );
        const kb = Math.max(1, Math.round(sizeBytes / 1024));
        this.metaEl.setText(`${labelName}  |  ${width}×${height} px  |  ${kb} KB`);
        this.statusEl.setText(`分析中 (${this.plugin.settings.model})...`);

        full = await streamVisionCompletion({
          baseUrl: this.plugin.settings.baseUrl,
          model: this.plugin.settings.model,
          apiKey: this.plugin.settings.apiKey,
          prompt,
          imageDataUrl: dataUrl,
          signal: controller.signal,
          onToken: (tok) => {
            this.lastOutput += tok;
            scheduleRender();
          },
        });
      }

      if (renderTimer !== null) window.clearTimeout(renderTimer);
      this.lastOutput = full.trim();
      this.outputEl.empty();
      await MarkdownRenderer.render(
        this.app,
        this.lastOutput,
        this.outputEl,
        renderSourcePath,
        this
      );
      this.statusEl.setText(`完成 (${engineLabel} · ${this.lastOutput.length} 字)`);
    } catch (err) {
      if (controller.signal.aborted) {
        this.statusEl.setText("已取消分析");
      } else {
        const msg = err instanceof Error ? err.message : String(err);
        this.statusEl.setText("分析失敗");
        this.outputEl.setText(`錯誤：${msg}`);
      }
    } finally {
      this.abortController = null;
      this.stopBtnEl.addClass("vlm-hidden");
    }
  }

  private async buildMarkdownBlock(): Promise<string> {
    const vaultFile = await this.ensureSelectedInVault();
    const now = new Date().toLocaleString("zh-HK", { hour12: false });
    const embed = vaultFile ? `![[${vaultFile.name}]]\n\n` : "";
    return [
      `## ${now} — ${vaultFile?.name ?? "圖片分析"}`,
      "",
      embed + `> [!info] Local VLM (${this.plugin.settings.model})`,
      `> **問題**：${this.lastPrompt}`,
      "",
      this.lastOutput,
      "",
    ].join("\n");
  }

  async insertIntoActiveNote(): Promise<void> {
    if (!this.lastOutput) {
      new Notice("未有分析結果可以插入");
      return;
    }
    const view = this.app.workspace.getActiveViewOfType(MarkdownView);
    if (!view) {
      new Notice("請先打開一篇 Markdown 筆記，或改按「寫入圖片筆記」");
      return;
    }
    const block = await this.buildMarkdownBlock();
    view.editor.replaceSelection("\n" + block + "\n");
    new Notice(`已插入到 ${view.file?.name ?? "當前筆記"}`);
  }

  async appendToLogNote(): Promise<void> {
    if (!this.lastOutput) {
      new Notice("未有分析結果可以寫入");
      return;
    }
    const notePath = this.plugin.settings.logNotePath;
    const existing = this.app.vault.getAbstractFileByPath(notePath);
    const block = "\n---\n\n" + (await this.buildMarkdownBlock());

    if (existing instanceof TFile) {
      await this.app.vault.append(existing, block);
      new Notice(`已寫入 ${notePath}`);
    } else {
      const today = new Date().toISOString().slice(0, 10);
      const header = `---\ntags:\n  - vlm-vision\n  - ai-analysis\ncreated: ${today}\n---\n\n# 📋 剪貼簿圖片筆記\n`;
      await this.app.vault.create(notePath, header + block);
      new Notice(`已建立並寫入 ${notePath}`);
    }
  }
}
