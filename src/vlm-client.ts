import { requestUrl } from "obsidian";

export interface HealthResult {
  ok: boolean;
  models: string[];
  error?: string;
}

export async function fetchModels(baseUrl: string, apiKey = ""): Promise<HealthResult> {
  const url = `${baseUrl.replace(/\/+$/, "")}/models`;
  const headers: Record<string, string> = {};
  if (apiKey) {
    headers["Authorization"] = `Bearer ${apiKey}`;
  }
  try {
    const resp = await requestUrl({ url, method: "GET", headers });
    const data = resp.json?.data;
    const models = Array.isArray(data)
      ? data
          .map((item: { id?: unknown }) => (typeof item?.id === "string" ? item.id : null))
          .filter((x: string | null): x is string => x !== null)
      : [];
    return { ok: true, models };
  } catch (err) {
    return {
      ok: false,
      models: [],
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

export async function resizeImageBufferToDataUrl(
  buffer: ArrayBuffer,
  mimeType: string,
  maxImagePx: number
): Promise<{ dataUrl: string; width: number; height: number }> {
  const blob = new Blob([buffer], { type: mimeType });
  const objectUrl = URL.createObjectURL(blob);
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error("無法解碼圖片格式"));
      el.src = objectUrl;
    });

    const origW = img.naturalWidth;
    const origH = img.naturalHeight;
    let targetW = origW;
    let targetH = origH;

    if (maxImagePx > 0 && Math.max(origW, origH) > maxImagePx) {
      const scale = maxImagePx / Math.max(origW, origH);
      targetW = Math.max(1, Math.round(origW * scale));
      targetH = Math.max(1, Math.round(origH * scale));
    }

    const canvas = document.createElement("canvas");
    canvas.width = targetW;
    canvas.height = targetH;
    const ctx = canvas.getContext("2d");
    if (!ctx) {
      throw new Error("無法建立 Canvas 壓縮圖片");
    }
    ctx.drawImage(img, 0, 0, targetW, targetH);

    const outMime = mimeType === "image/png" ? "image/png" : "image/jpeg";
    const dataUrl =
      outMime === "image/jpeg"
        ? canvas.toDataURL("image/jpeg", 0.88)
        : canvas.toDataURL("image/png");

    return { dataUrl, width: origW, height: origH };
  } finally {
    URL.revokeObjectURL(objectUrl);
  }
}

export async function streamVisionCompletion(params: {
  baseUrl: string;
  model: string;
  apiKey?: string;
  prompt: string;
  imageDataUrl: string;
  signal: AbortSignal;
  onToken: (token: string) => void;
}): Promise<string> {
  const url = `${params.baseUrl.replace(/\/+$/, "")}/chat/completions`;
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
  };
  if (params.apiKey) {
    headers["Authorization"] = `Bearer ${params.apiKey}`;
  }

  const body = {
    model: params.model,
    stream: true,
    messages: [
      {
        role: "user",
        content: [
          { type: "text", text: params.prompt },
          { type: "image_url", image_url: { url: params.imageDataUrl } },
        ],
      },
    ],
  };

  // Try native streaming fetch first; if CORS blocks it, fall back to Obsidian requestUrl (non-streaming)
  try {
    const resp = await fetch(url, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
      signal: params.signal,
    });

    if (!resp.ok) {
      const errText = await resp.text();
      let detail = errText.slice(0, 300);
      try {
        const parsed = JSON.parse(errText);
        if (parsed?.error?.message) {
          detail = String(parsed.error.message);
        }
      } catch {
        // keep raw text
      }
      const httpErr = new Error(
        `本地伺服器回報 HTTP ${resp.status}：${detail}\n` +
          `（提示：請確認 ${params.baseUrl} 載入咗支援圖片嘅 Vision 模型，或者直接喺頂部切換去「Antigravity Vision (agy)」即時使用）`
      );
      (httpErr as Error & { isHttpError?: boolean }).isHttpError = true;
      throw httpErr;
    }

    const contentType = resp.headers.get("content-type") || "";
    if (contentType.includes("application/json") || !resp.body) {
      const json = await resp.json();
      const text = json?.choices?.[0]?.message?.content ?? "";
      if (text) params.onToken(String(text));
      return String(text);
    }

    const reader = resp.body.getReader();
    const decoder = new TextDecoder("utf-8");
    let buffer = "";
    let full = "";

    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split("\n");
      buffer = lines.pop() ?? "";

      for (const rawLine of lines) {
        const line = rawLine.trim();
        if (!line || !line.startsWith("data:")) continue;
        const dataStr = line.slice(5).trim();
        if (dataStr === "[DONE]") return full;
        try {
          const chunk = JSON.parse(dataStr);
          const token = chunk?.choices?.[0]?.delta?.content;
          if (typeof token === "string" && token.length > 0) {
            full += token;
            params.onToken(token);
          }
        } catch {
          // ignore partial or keep-alive SSE comments
        }
      }
    }
    return full;
  } catch (err) {
    if (params.signal.aborted || (err as Error & { isHttpError?: boolean })?.isHttpError) {
      throw err;
    }
    // Only fall back to Obsidian's CORS-free requestUrl on network/CORS errors (not HTTP 4xx/5xx)
    const fallbackBody = { ...body, stream: false };
    try {
      const resp = await requestUrl({
        url,
        method: "POST",
        headers,
        body: JSON.stringify(fallbackBody),
        throw: false,
      });
      if (resp.status >= 400) {
        let detail = resp.text.slice(0, 300);
        try {
          if (resp.json?.error?.message) detail = String(resp.json.error.message);
        } catch {
          // ignore
        }
        throw new Error(
          `本地伺服器回報 HTTP ${resp.status}：${detail}\n` +
            `（提示：請確認 ${params.baseUrl} 載入咗支援圖片嘅 Vision 模型，或者直接喺頂部切換去「Antigravity Vision (agy)」）`
        );
      }
      const text = String(resp.json?.choices?.[0]?.message?.content ?? "");
      if (text) {
        params.onToken(text);
      }
      return text;
    } catch (fallbackErr) {
      throw fallbackErr instanceof Error ? fallbackErr : new Error(String(fallbackErr));
    }
  }
}
