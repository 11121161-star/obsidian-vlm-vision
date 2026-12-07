import { Menu, Plugin, TAbstractFile, TFile, WorkspaceLeaf } from "obsidian";
import {
  DEFAULT_SETTINGS,
  DefaultPlacement,
  VLMVisionSettings,
  VLMVisionSettingTab,
} from "./settings";
import { VIEW_TYPE_VLM_VISION, VLMVisionView } from "./vision-view";

const IMAGE_EXTS = new Set(["png", "jpg", "jpeg", "webp", "gif", "bmp", "svg"]);

export default class LocalVLMVisionPlugin extends Plugin {
  settings: VLMVisionSettings = { ...DEFAULT_SETTINGS };

  async onload(): Promise<void> {
    await this.loadSettings();

    this.registerView(VIEW_TYPE_VLM_VISION, (leaf) => new VLMVisionView(leaf, this));

    this.addRibbonIcon("eye", "打開 Local VLM Vision", () => {
      void this.activateView(this.settings.defaultPlacement);
    });

    this.addCommand({
      id: "open-vlm-vision-main-tab",
      name: "Open Local VLM Vision in Main Tab (Wide Layout)",
      callback: () => void this.activateView("tab"),
    });

    this.addCommand({
      id: "open-vlm-vision-sidebar",
      name: "Open Local VLM Vision in Right Sidebar",
      callback: () => void this.activateView("sidebar"),
    });

    this.addCommand({
      id: "open-vlm-vision-window",
      name: "Open Local VLM Vision in Pop-out Window",
      callback: () => void this.activateView("window"),
    });

    this.addCommand({
      id: "search-mac-images-vlm",
      name: "Search Mac images with Local VLM Vision (Spotlight)",
      callback: async () => {
        const view = await this.activateView("tab");
        view?.setSourceMode("mac");
      },
    });

    this.addCommand({
      id: "paste-and-analyze-clipboard-image",
      name: "Paste clipboard image and analyze with Local VLM",
      callback: async () => {
        const view = await this.activateView(this.settings.defaultPlacement);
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
                const view = await this.activateView(this.settings.defaultPlacement);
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

  private getTargetLeaf(placement: DefaultPlacement): WorkspaceLeaf | null {
    const { workspace } = this.app;
    if (placement === "sidebar") {
      return workspace.getRightLeaf(false);
    }
    if (placement === "window") {
      return workspace.getLeaf("window");
    }
    return workspace.getLeaf("tab");
  }

  async activateView(placement: DefaultPlacement = "tab"): Promise<VLMVisionView | null> {
    const { workspace } = this.app;
    const existing = workspace.getLeavesOfType(VIEW_TYPE_VLM_VISION)[0];
    if (existing) {
      workspace.revealLeaf(existing);
      return existing.view instanceof VLMVisionView ? existing.view : null;
    }

    const leaf = this.getTargetLeaf(placement);
    if (!leaf) return null;
    await leaf.setViewState({ type: VIEW_TYPE_VLM_VISION, active: true });
    workspace.revealLeaf(leaf);
    return leaf.view instanceof VLMVisionView ? leaf.view : null;
  }

  async moveOrOpenView(placement: DefaultPlacement, currentView?: VLMVisionView): Promise<void> {
    const { workspace } = this.app;
    const newLeaf = this.getTargetLeaf(placement);
    if (!newLeaf) return;
    await newLeaf.setViewState({ type: VIEW_TYPE_VLM_VISION, active: true });
    workspace.revealLeaf(newLeaf);
    if (currentView && currentView.leaf !== newLeaf) {
      currentView.leaf.detach();
    }
  }

  async loadSettings(): Promise<void> {
    this.settings = Object.assign({}, DEFAULT_SETTINGS, await this.loadData());
  }

  async saveSettings(): Promise<void> {
    await this.saveData(this.settings);
  }
}
