import { ItemView, MarkdownRenderer, MarkdownView, Notice, TFile, WorkspaceLeaf } from "obsidian";
import type LocalVLMVisionPlugin from "./main";
import { fetchModels, resizeImageBufferToDataUrl, streamVisionCompletion } from "./vlm-client";

export const VIEW_TYPE_VLM_VISION = "vlm-vision-view";

const IMAGE_EXTS = new Set(["png", "jpg", "jpeg", "webp", "gif", "bmp", "svg"]);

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

export class VLMVisionView extends ItemView {
  plugin: LocalVLMVisionPlugin;

  private selectedFile: TFile | null = null;
  private lastOutput = "";
  private lastPrompt = "";
  private abortController: AbortController | null = null;

  private healthEl!: HTMLElement;
  private modelSelectEl!: HTMLSelectElement;
  private searchInputEl!: HTMLInputElement;
  private imageListEl!: HTMLElement;
  private previewImgEl!: HTMLImageElement;
  private previewEmptyEl!: HTMLElement;
  private metaEl!: HTMLElement;
  private customPromptEl!: HTMLInputElement;
  private statusEl!: HTMLElement;
  private outputEl!: HTMLElement;
  private stopBtnEl!: HTMLButtonElement;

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

    // 1. Top status + model selector bar
    const topBar = root.createDiv({ cls: "vlm-topbar" });
    this.healthEl = topBar.createSpan({ cls: "vlm-health", text: "檢查連線中..." });
    const modelRow = topBar.createDiv({ cls: "vlm-model-row" });
    this.modelSelectEl = modelRow.createEl("select", { cls: "vlm-model-select" });
    this.modelSelectEl.addEventListener("change", async () => {
      this.plugin.settings.model = this.modelSelectEl.value;
      await this.plugin.saveSettings();
    });
    const refreshBtn = modelRow.createEl("button", { text: "↻", cls: "vlm-icon-btn" });
    refreshBtn.title = "重新檢查本地伺服器同模型清單";
    refreshBtn.addEventListener("click", () => void this.refreshHealth());

    // 2. Vault image picker + Paste Clipboard button
    const pickerHeader = root.createDiv({ cls: "vlm-picker-row" });
    this.searchInputEl = pickerHeader.createEl("input", {
      type: "text",
      placeholder: "搜尋 Vault 圖片...",
      cls: "vlm-search-input",
    });
    this.searchInputEl.addEventListener("input", () => this.renderImageList());

    const pasteBtn = pickerHeader.createEl("button", {
      text: "📋 貼上剪貼簿",
      cls: "vlm-btn-secondary",
    });
    pasteBtn.addEventListener("click", () => void this.pasteFromClipboard());

    this.imageListEl = root.createDiv({ cls: "vlm-image-list" });

    // 3. High-Res Native Preview (supports drag & drop)
    const previewBox = root.createDiv({ cls: "vlm-preview-box" });
    this.previewEmptyEl = previewBox.createDiv({
      cls: "vlm-preview-empty",
      text: "揀一張 Vault 圖片、拖入圖片，或按「貼上剪貼簿」",
    });
    this.previewImgEl = previewBox.createEl("img", { cls: "vlm-preview-img vlm-hidden" });
    this.previewImgEl.addEventListener("click", () => {
      if (this.selectedFile) {
        void this.app.workspace.getLeaf(true).openFile(this.selectedFile);
      }
    });
    this.metaEl = root.createDiv({ cls: "vlm-meta" });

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

    // 4. Action buttons + Custom question
    const actionsRow = root.createDiv({ cls: "vlm-actions-row" });
    const descBtn = actionsRow.createEl("button", { text: "✨ 描述分析", cls: "mod-cta" });
    descBtn.addEventListener("click", () =>
      void this.runAnalysis(this.plugin.settings.defaultPrompt)
    );

    const ocrBtn = actionsRow.createEl("button", { text: "🔤 OCR 抽字" });
    ocrBtn.addEventListener("click", () => void this.runAnalysis(this.plugin.settings.ocrPrompt));

    this.stopBtnEl = actionsRow.createEl("button", { text: "⏹ 停止", cls: "vlm-hidden" });
    this.stopBtnEl.addEventListener("click", () => this.cancelAnalysis());

    const askRow = root.createDiv({ cls: "vlm-ask-row" });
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

    // 5. Streaming Output + Save buttons
    this.statusEl = root.createDiv({ cls: "vlm-status" });
    this.outputEl = root.createDiv({ cls: "vlm-output markdown-rendered" });

    const saveRow = root.createDiv({ cls: "vlm-save-row" });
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

    this.renderImageList();
    void this.refreshHealth();
  }

  async onClose(): Promise<void> {
    this.cancelAnalysis();
  }

  async refreshHealth(): Promise<void> {
    this.healthEl.setText("檢查中...");
    this.healthEl.removeClass("vlm-online", "vlm-offline");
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
    const query = this.searchInputEl.value.trim().toLowerCase();
    const files = this.app.vault
      .getFiles()
      .filter((f) => IMAGE_EXTS.has(f.extension.toLowerCase()))
      .filter((f) => !query || f.path.toLowerCase().includes(query))
      .sort((a, b) => b.stat.mtime - a.stat.mtime)
      .slice(0, 60);

    if (files.length === 0) {
      this.imageListEl.createDiv({ cls: "vlm-empty-list", text: "找不到符合嘅圖片" });
      return;
    }

    for (const file of files) {
      const item = this.imageListEl.createDiv({
        cls:
          "vlm-image-item" +
          (this.selectedFile?.path === file.path ? " is-selected" : ""),
      });
      item.createSpan({ text: file.name, cls: "vlm-image-name" });
      item.title = file.path;
      item.addEventListener("click", () => this.selectImage(file));
    }
  }

  selectImage(file: TFile, autoAnalyze = false): void {
    this.selectedFile = file;
    const src = this.app.vault.getResourcePath(file);
    this.previewImgEl.src = src;
    this.previewImgEl.removeClass("vlm-hidden");
    this.previewEmptyEl.addClass("vlm-hidden");

    const kb = Math.max(1, Math.round(file.stat.size / 1024));
    this.metaEl.setText(`${file.name}  |  ${kb} KB  |  點擊圖片可開全頁大圖`);
    this.renderImageList();

    if (autoAnalyze) {
      void this.runAnalysis(this.plugin.settings.defaultPrompt);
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

  private async saveDroppedOrPastedImage(file: File, autoAnalyze = false): Promise<void> {
    const folder = this.plugin.settings.attachmentsFolder;
    if (folder && !this.app.vault.getAbstractFileByPath(folder)) {
      await this.app.vault.createFolder(folder);
    }
    const ext = (file.name.split(".").pop() || "png").toLowerCase();
    const stamp = new Date().toISOString().replace(/[-:T]/g, "").slice(0, 14);
    const filename = `vlm_${stamp}.${ext}`;
    const targetPath = folder ? `${folder}/${filename}` : filename;
    const buf = await file.arrayBuffer();
    const created = await this.app.vault.createBinary(targetPath, buf);
    new Notice(`已儲存圖片：${created.path}`);
    this.selectImage(created, autoAnalyze);
  }

  cancelAnalysis(): void {
    if (this.abortController) {
      this.abortController.abort();
      this.abortController = null;
    }
    this.stopBtnEl.addClass("vlm-hidden");
  }

  async runAnalysis(prompt: string): Promise<void> {
    if (!this.selectedFile) {
      new Notice("請先揀一張圖片或貼上剪貼簿圖片");
      return;
    }
    this.cancelAnalysis();

    const file = this.selectedFile;
    this.lastPrompt = prompt;
    this.lastOutput = "";
    this.outputEl.empty();
    this.stopBtnEl.removeClass("vlm-hidden");
    this.statusEl.setText(`正在壓縮圖片並連線 ${this.plugin.settings.model}...`);

    const controller = new AbortController();
    this.abortController = controller;

    try {
      const buf = await this.app.vault.readBinary(file);
      const { dataUrl, width, height } = await resizeImageBufferToDataUrl(
        buf,
        guessMime(file.extension),
        this.plugin.settings.maxImagePx
      );
      const kb = Math.max(1, Math.round(file.stat.size / 1024));
      this.metaEl.setText(`${file.name}  |  ${width}×${height} px  |  ${kb} KB`);
      this.statusEl.setText(`分析中 (${this.plugin.settings.model})...`);

      let renderTimer: number | null = null;
      const scheduleRender = () => {
        if (renderTimer !== null) return;
        renderTimer = window.setTimeout(() => {
          renderTimer = null;
          this.outputEl.empty();
          void MarkdownRenderer.render(this.app, this.lastOutput, this.outputEl, file.path, this);
        }, 80);
      };

      const full = await streamVisionCompletion({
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

      if (renderTimer !== null) window.clearTimeout(renderTimer);
      this.lastOutput = full.trim();
      this.outputEl.empty();
      await MarkdownRenderer.render(this.app, this.lastOutput, this.outputEl, file.path, this);
      this.statusEl.setText(`完成 (${this.plugin.settings.model} · ${this.lastOutput.length} 字)`);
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

  private buildMarkdownBlock(): string {
    const file = this.selectedFile;
    const now = new Date().toLocaleString("zh-HK", { hour12: false });
    const embed = file ? `![[${file.name}]]\n\n` : "";
    return [
      `## ${now} — ${file?.name ?? "圖片分析"}`,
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
    view.editor.replaceSelection("\n" + this.buildMarkdownBlock() + "\n");
    new Notice(`已插入到 ${view.file?.name ?? "當前筆記"}`);
  }

  async appendToLogNote(): Promise<void> {
    if (!this.lastOutput) {
      new Notice("未有分析結果可以寫入");
      return;
    }
    const notePath = this.plugin.settings.logNotePath;
    const existing = this.app.vault.getAbstractFileByPath(notePath);
    const block = "\n---\n\n" + this.buildMarkdownBlock();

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
