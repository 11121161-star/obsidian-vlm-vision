import { Menu, Plugin, TAbstractFile, TFile } from "obsidian";
import { DEFAULT_SETTINGS, VLMVisionSettings, VLMVisionSettingTab } from "./settings";
import { VIEW_TYPE_VLM_VISION, VLMVisionView } from "./vision-view";

const IMAGE_EXTS = new Set(["png", "jpg", "jpeg", "webp", "gif", "bmp", "svg"]);

export default class LocalVLMVisionPlugin extends Plugin {
  settings: VLMVisionSettings = { ...DEFAULT_SETTINGS };

  async onload(): Promise<void> {
    await this.loadSettings();

    this.registerView(VIEW_TYPE_VLM_VISION, (leaf) => new VLMVisionView(leaf, this));

    this.addRibbonIcon("eye", "打開 Local VLM Vision", () => {
      void this.activateView();
    });

    this.addCommand({
      id: "open-vlm-vision-sidebar",
      name: "Open Local VLM Vision sidebar",
      callback: () => void this.activateView(),
    });

    this.addCommand({
      id: "paste-and-analyze-clipboard-image",
      name: "Paste clipboard image and analyze with Local VLM",
      callback: async () => {
        const view = await this.activateView();
        await view?.pasteFromClipboard();
      },
    });

    this.registerEvent(
      this.app.workspace.on("file-menu", (menu: Menu, file: TAbstractFile) => {
        if (file instanceof TFile && IMAGE_EXTS.has(file.extension.toLowerCase())) {
          menu.addItem((item) => {
            item
              .setTitle("用 Local VLM 分析呢張圖")
              .setIcon("eye")
              .onClick(async () => {
                const view = await this.activateView();
                view?.selectImage(file, true);
              });
          });
        }
      })
    );

    this.addSettingTab(new VLMVisionSettingTab(this.app, this));
  }

  onunload(): void {
    this.app.workspace.detachLeavesOfType(VIEW_TYPE_VLM_VISION);
  }

  async activateView(): Promise<VLMVisionView | null> {
    const { workspace } = this.app;
    let leaf = workspace.getLeavesOfType(VIEW_TYPE_VLM_VISION)[0];
    if (!leaf) {
      const rightLeaf = workspace.getRightLeaf(false);
      if (!rightLeaf) return null;
      leaf = rightLeaf;
      await leaf.setViewState({ type: VIEW_TYPE_VLM_VISION, active: true });
    }
    workspace.revealLeaf(leaf);
    return leaf.view instanceof VLMVisionView ? leaf.view : null;
  }

  async loadSettings(): Promise<void> {
    this.settings = Object.assign({}, DEFAULT_SETTINGS, await this.loadData());
  }

  async saveSettings(): Promise<void> {
    await this.saveData(this.settings);
  }
}
