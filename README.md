# Local VLM Vision (Obsidian Plugin)

An Obsidian desktop plugin to preview Vault images, screenshots, and clipboard images in full resolution and analyze them **100% locally** using any OpenAI-compatible Vision-Language Model server (**llama-swap**, **mlx-vlm**, **LM Studio**, **OMLX**).

## Features

- **Native High-Res Preview**: Browse Vault images, drag & drop from Finder, or paste directly from the macOS clipboard with crisp full-resolution previews.
- **Right-Click Context Menu**: Right-click any image in Obsidian's file explorer → **用 Local VLM 分析呢張圖**.
- **Real-Time Streaming Output**: Token-by-token Markdown rendering for Describe, OCR, or custom questions, with a Stop button.
- **Auto Health Check & Model Picker**: Probes `/v1/models` automatically and lets you switch models from the sidebar.
- **One-Click Note Saving**: Insert analysis + `![[image]]` into your active note or append to `剪貼簿圖片筆記.md`.
- **Automatic Canvas Resizing**: Scales down 4K/5K screenshots before sending so local Apple Silicon models stay fast.

## Installation (Manual)

1. Build the plugin:
   ```bash
   npm install
   npm run build
   ```
2. Copy `main.js`, `manifest.json`, and `styles.css` to:
   `<YourVault>/.obsidian/plugins/obsidian-vlm-vision/`
3. Reload Obsidian → **Settings → Community plugins** → enable **Local VLM Vision**.

## Supported Local Backends

- **llama-swap / mlx-vlm**: `http://localhost:8080/v1` (e.g. `qwen-8b-fast` / `Qwen3-VL-8B-Instruct-MLX-4bit`)
- **LM Studio**: `http://localhost:1234/v1`
- **OMLX**: `http://localhost:8000/v1`

## License

MIT
