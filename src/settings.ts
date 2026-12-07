import { App, Notice, PluginSettingTab, Setting } from "obsidian";
import type LocalVLMVisionPlugin from "./main";
import { fetchModels } from "./vlm-client";

export type DefaultPlacement = "tab" | "sidebar" | "window";
export type VisionEngine = "agy" | "openai" | "apple-ocr";

export interface VLMVisionSettings {
  engine: VisionEngine;
  baseUrl: string;
  model: string;
  apiKey: string;
  maxImagePx: number;
  logNotePath: string;
  attachmentsFolder: string;
  defaultPlacement: DefaultPlacement;
  defaultPrompt: string;
  ocrPrompt: string;
}

export const DEFAULT_SETTINGS: VLMVisionSettings = {
  engine: "agy",
  baseUrl: "http://localhost:8080/v1",
  model: "qwen-8b-fast",
  apiKey: "",
  maxImagePx: 1280,
  logNotePath: "剪貼簿圖片筆記.md",
  attachmentsFolder: "附件",
  defaultPlacement: "tab",
  defaultPrompt:
    "請用簡潔香港廣東話分析呢張圖：先用一句總結主題，再列出 3-5 個重點（如有重要文字或數據請一併抽出），最後加一句建議行動。",
  ocrPrompt:
    "請精準抽出呢張圖片入面所有可見文字，盡量保留原本排版、標題、表格或程式碼格式（以 Markdown 輸出）。",
};

export const PRESETS: Record<string, { label: string; baseUrl: string; model: string }> = {
  llamaswap: {
    label: "llama-swap / mlx-vlm (:8080)",
    baseUrl: "http://localhost:8080/v1",
    model: "qwen-8b-fast",
  },
  lmstudio: {
    label: "LM Studio (:1234)",
    baseUrl: "http://localhost:1234/v1",
    model: "qwen3-vl-8b-instruct",
  },
  omlx: {
    label: "OMLX (:8000)",
    baseUrl: "http://localhost:8000/v1",
    model: "Qwen3-VL-8B-Instruct-MLX-4bit",
  },
};

export class VLMVisionSettingTab extends PluginSettingTab {
  plugin: LocalVLMVisionPlugin;

  constructor(app: App, plugin: LocalVLMVisionPlugin) {
    super(app, plugin);
    this.plugin = plugin;
  }

  display(): void {
    const { containerEl } = this;
    containerEl.empty();

    containerEl.createEl("h2", { text: "Local VLM Vision 設定" });

    new Setting(containerEl)
      .setName("分析引擎 (Vision Engine)")
      .setDesc("預設使用 Antigravity Vision (agy CLI) 免架設本地模型；亦可隨時切換 Apple 離線 OCR 或本地 VLM 伺服器。")
      .addDropdown((dd) =>
        dd
          .addOption("agy", "⚡ Antigravity Vision (agy CLI — 推薦)")
          .addOption("apple-ocr", "🍎 Apple Vision 離線 OCR (秒抽字)")
          .addOption("openai", "🔌 本地 VLM Server (mlx-vlm / LM Studio / OMLX)")
          .setValue(this.plugin.settings.engine)
          .onChange(async (value) => {
            this.plugin.settings.engine = value as VisionEngine;
            await this.plugin.saveSettings();
          })
      );

    new Setting(containerEl)
      .setName("預設開啟版面位置")
      .setDesc("點擊左側眼睛圖示時，預設喺主視窗分頁（寬螢幕三欄）、右側邊欄定係獨立視窗打開。")
      .addDropdown((dd) =>
        dd
          .addOption("tab", "主視窗分頁（寬螢幕三欄）")
          .addOption("sidebar", "右側邊欄（直式）")
          .addOption("window", "獨立浮動視窗")
          .setValue(this.plugin.settings.defaultPlacement)
          .onChange(async (value) => {
            this.plugin.settings.defaultPlacement = value as DefaultPlacement;
            await this.plugin.saveSettings();
          })
      );

    new Setting(containerEl)
      .setName("快速套用後端預設")
      .setDesc("一鍵切換 llama-swap / mlx-vlm、LM Studio 或 OMLX 連線設定。")
      .addButton((btn) =>
        btn.setButtonText(PRESETS.llamaswap.label).onClick(async () => {
          this.plugin.settings.baseUrl = PRESETS.llamaswap.baseUrl;
          this.plugin.settings.model = PRESETS.llamaswap.model;
          await this.plugin.saveSettings();
          this.display();
          new Notice("已套用 llama-swap / mlx-vlm 預設");
        })
      )
      .addButton((btn) =>
        btn.setButtonText(PRESETS.lmstudio.label).onClick(async () => {
          this.plugin.settings.baseUrl = PRESETS.lmstudio.baseUrl;
          this.plugin.settings.model = PRESETS.lmstudio.model;
          await this.plugin.saveSettings();
          this.display();
          new Notice("已套用 LM Studio 預設");
        })
      )
      .addButton((btn) =>
        btn.setButtonText(PRESETS.omlx.label).onClick(async () => {
          this.plugin.settings.baseUrl = PRESETS.omlx.baseUrl;
          this.plugin.settings.model = PRESETS.omlx.model;
          await this.plugin.saveSettings();
          this.display();
          new Notice("已套用 OMLX 預設");
        })
      );

    new Setting(containerEl)
      .setName("VLM Base URL")
      .setDesc("OpenAI 相容介面網址（例如 http://localhost:8080/v1）。")
      .addText((text) =>
        text
          .setPlaceholder("http://localhost:8080/v1")
          .setValue(this.plugin.settings.baseUrl)
          .onChange(async (value) => {
            this.plugin.settings.baseUrl = value.trim().replace(/\/+$/, "");
            await this.plugin.saveSettings();
          })
      )
      .addButton((btn) =>
        btn.setButtonText("測試連線").onClick(async () => {
          const res = await fetchModels(
            this.plugin.settings.baseUrl,
            this.plugin.settings.apiKey
          );
          if (res.ok) {
            new Notice(`連線成功！找到 ${res.models.length} 個模型：${res.models.join(", ")}`);
          } else {
            new Notice(`連線失敗：${res.error}`, 6000);
          }
        })
      );

    new Setting(containerEl)
      .setName("模型名稱 (Model ID)")
      .setDesc("伺服器回報嘅模型 ID（例如 qwen-8b-fast）。")
      .addText((text) =>
        text
          .setPlaceholder("qwen-8b-fast")
          .setValue(this.plugin.settings.model)
          .onChange(async (value) => {
            this.plugin.settings.model = value.trim();
            await this.plugin.saveSettings();
          })
      );

    new Setting(containerEl)
      .setName("API Key（可留空）")
      .setDesc("本地模型伺服器通常唔需要填寫。")
      .addText((text) =>
        text
          .setPlaceholder("optional")
          .setValue(this.plugin.settings.apiKey)
          .onChange(async (value) => {
            this.plugin.settings.apiKey = value.trim();
            await this.plugin.saveSettings();
          })
      );

    new Setting(containerEl)
      .setName("送出前最大圖片邊長 (px)")
      .setDesc("自動將過大嘅 4K/5K 截圖縮細再傳給本地模型，加快分析速度。")
      .addText((text) =>
        text
          .setPlaceholder("1280")
          .setValue(String(this.plugin.settings.maxImagePx))
          .onChange(async (value) => {
            const n = parseInt(value, 10);
            if (!Number.isNaN(n) && n >= 256 && n <= 4096) {
              this.plugin.settings.maxImagePx = n;
              await this.plugin.saveSettings();
            }
          })
      );

    new Setting(containerEl)
      .setName("預設匯入筆記路徑")
      .setDesc("點擊「附加到筆記」時寫入嘅 Markdown 檔案。")
      .addText((text) =>
        text
          .setPlaceholder("剪貼簿圖片筆記.md")
          .setValue(this.plugin.settings.logNotePath)
          .onChange(async (value) => {
            this.plugin.settings.logNotePath = value.trim() || "剪貼簿圖片筆記.md";
            await this.plugin.saveSettings();
          })
      );

    new Setting(containerEl)
      .setName("貼上圖片儲存資料夾")
      .setDesc("從剪貼簿貼上或拖拉新圖片時，會自動存到呢個 Vault 資料夾。")
      .addText((text) =>
        text
          .setPlaceholder("附件")
          .setValue(this.plugin.settings.attachmentsFolder)
          .onChange(async (value) => {
            this.plugin.settings.attachmentsFolder = value.trim().replace(/^\/+|\/+$/g, "");
            await this.plugin.saveSettings();
          })
      );

    new Setting(containerEl)
      .setName("預設分析指令 (Describe Prompt)")
      .addTextArea((text) => {
        text
          .setValue(this.plugin.settings.defaultPrompt)
          .onChange(async (value) => {
            this.plugin.settings.defaultPrompt = value;
            await this.plugin.saveSettings();
          });
        text.inputEl.rows = 3;
        text.inputEl.style.width = "100%";
      });

    new Setting(containerEl)
      .setName("OCR 抽字指令 (OCR Prompt)")
      .addTextArea((text) => {
        text
          .setValue(this.plugin.settings.ocrPrompt)
          .onChange(async (value) => {
            this.plugin.settings.ocrPrompt = value;
            await this.plugin.saveSettings();
          });
        text.inputEl.rows = 3;
        text.inputEl.style.width = "100%";
      });
  }
}
