import { spawn } from "child_process";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";

const EXTRA_PATH = "/Users/v/.local/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin";

const SWIFT_OCR_SCRIPT = `
import Foundation
import Vision
import AppKit

guard CommandLine.arguments.count >= 2 else { exit(1) }
let imagePath = CommandLine.arguments[1]
guard let nsImage = NSImage(contentsOfFile: imagePath),
      var rect = Optional(CGRect(origin: .zero, size: nsImage.size)),
      let cgImage = nsImage.cgImage(forProposedRect: &rect, context: nil, hints: nil) else {
    fputs("Failed to load image\\n", stderr)
    exit(1)
}
let req = VNRecognizeTextRequest()
req.recognitionLevel = .accurate
req.usesLanguageCorrection = true
req.recognitionLanguages = ["zh-Hant", "zh-Hans", "en-US"]
let handler = VNImageRequestHandler(cgImage: cgImage, options: [:])
do {
    try handler.perform([req])
    let lines = (req.results ?? []).compactMap { $0.topCandidates(1).first?.string }
    print(lines.joined(separator: "\\n"))
} catch {
    fputs("OCR error: \\(error)\\n", stderr)
    exit(1)
}
`;

export function findAgyBinary(): string | null {
  const candidates = [
    path.join(os.homedir(), ".local", "bin", "agy"),
    "/opt/homebrew/bin/agy",
    "/usr/local/bin/agy",
  ];
  for (const p of candidates) {
    if (fs.existsSync(p)) return p;
  }
  return null;
}

export async function runAgyVision(params: {
  imagePath: string;
  prompt: string;
  signal: AbortSignal;
  onToken: (chunk: string) => void;
}): Promise<string> {
  const agyBin = findAgyBinary();
  if (!agyBin) {
    throw new Error("找不到 `agy` CLI（~/.local/bin/agy）。請確認已安裝 Antigravity CLI，或切換到其他引擎。");
  }

  const imageDir = path.dirname(params.imagePath);
  const fullPrompt = `請讀取圖片檔案「${params.imagePath}」，直接回答以下要求（不要加任何寒暄或解釋工具步驟）：\n\n${params.prompt}`;

  return await new Promise<string>((resolve, reject) => {
    const child = spawn(
      agyBin,
      [
        "-p",
        fullPrompt,
        "--add-dir",
        imageDir,
        "--dangerously-skip-permissions",
        "--disable-slash-commands",
        "--effort",
        "low",
        "--output-format",
        "text",
        "--print-timeout",
        "120s",
      ],
      {
        env: { ...process.env, PATH: `${EXTRA_PATH}:${process.env.PATH ?? ""}` },
      }
    );

    let stdout = "";
    let stderr = "";

    const onAbort = () => {
      child.kill("SIGTERM");
      reject(new DOMException("Aborted", "AbortError"));
    };
    if (params.signal.aborted) {
      onAbort();
      return;
    }
    params.signal.addEventListener("abort", onAbort, { once: true });

    child.stdout.on("data", (buf: Buffer) => {
      const text = buf.toString("utf-8");
      stdout += text;
      params.onToken(text);
    });

    child.stderr.on("data", (buf: Buffer) => {
      stderr += buf.toString("utf-8");
    });

    child.on("error", (err) => {
      params.signal.removeEventListener("abort", onAbort);
      reject(err);
    });

    child.on("close", (code) => {
      params.signal.removeEventListener("abort", onAbort);
      if (params.signal.aborted) return;
      if (code !== 0) {
        reject(new Error(`agy CLI 執行失敗 (exit ${code}): ${(stderr || stdout).trim().slice(0, 300)}`));
        return;
      }
      resolve(stdout.trim());
    });
  });
}

export async function runAppleVisionOCR(params: {
  imagePath: string;
  signal: AbortSignal;
}): Promise<string> {
  const scriptPath = path.join(os.tmpdir(), "obsidian_vlm_vision_ocr.swift");
  await fs.promises.writeFile(scriptPath, SWIFT_OCR_SCRIPT, "utf-8");

  return await new Promise<string>((resolve, reject) => {
    const child = spawn("/usr/bin/swift", [scriptPath, params.imagePath], {
      env: { ...process.env, PATH: `${EXTRA_PATH}:${process.env.PATH ?? ""}` },
    });

    let stdout = "";
    let stderr = "";

    const onAbort = () => {
      child.kill("SIGTERM");
      reject(new DOMException("Aborted", "AbortError"));
    };
    if (params.signal.aborted) {
      onAbort();
      return;
    }
    params.signal.addEventListener("abort", onAbort, { once: true });

    child.stdout.on("data", (buf: Buffer) => {
      stdout += buf.toString("utf-8");
    });
    child.stderr.on("data", (buf: Buffer) => {
      stderr += buf.toString("utf-8");
    });
    child.on("error", (err) => {
      params.signal.removeEventListener("abort", onAbort);
      reject(err);
    });
    child.on("close", (code) => {
      params.signal.removeEventListener("abort", onAbort);
      if (params.signal.aborted) return;
      if (code !== 0) {
        reject(new Error(`Apple Vision OCR 失敗 (exit ${code}): ${stderr.trim().slice(0, 200)}`));
        return;
      }
      const cleaned = stdout.trim();
      resolve(
        cleaned
          ? `### Apple Vision 離線 OCR 文字\n\n\`\`\`text\n${cleaned}\n\`\`\``
          : "（圖片中未偵測到可辨識文字）"
      );
    });
  });
}
