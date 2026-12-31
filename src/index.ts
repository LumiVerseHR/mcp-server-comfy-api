#!/usr/bin/env node

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";

const API_BASE_URL =
  process.env.COMFY_API_URL || "https://comfy-api.nichetide.com";
const API_KEY = process.env.COMFY_API_KEY || "";
const POLL_INTERVAL = 2000;
const POLL_TIMEOUT = 180000;

let seriesIdCache: number | null = null;

async function apiFetch(
  path: string,
  options?: RequestInit
): Promise<Response> {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    ...(API_KEY ? { "X-API-Key": API_KEY } : {}),
    ...(options?.headers as Record<string, string> | undefined),
  };
  const res = await fetch(`${API_BASE_URL}${path}`, {
    ...options,
    headers,
  });
  if (!res.ok) {
    const body = await res.text().catch(() => "");
    throw new Error(`API ${res.status}: ${body}`);
  }
  return res;
}

async function getApiGeneratedSeriesId(): Promise<number> {
  if (seriesIdCache !== null) return seriesIdCache;

  const res = await apiFetch("/series");
  const series: Array<{ id: number; name: string }> = await res.json();
  const existing = series.find((s) => s.name === "API_generated");
  if (existing) {
    seriesIdCache = existing.id;
    return seriesIdCache;
  }

  const createRes = await apiFetch("/series", {
    method: "POST",
    body: JSON.stringify({
      name: "API_generated",
      description: "Auto-created series for images generated via API/MCP",
      is_private: true,
    }),
  });
  const created: { id: number } = await createRes.json();
  seriesIdCache = created.id;
  return seriesIdCache;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

const IMAGE_TYPES: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  webp: "image/webp",
  gif: "image/gif",
  bmp: "image/bmp",
};
const JOB_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Turn one reference_images entry into a filename the backend can resolve: a job id
 *  becomes that job's first output, a local file is uploaded, anything else is taken as
 *  a filename already on the server (a gallery output or an earlier upload). */
async function resolveReference(ref: string): Promise<string> {
  if (JOB_ID_RE.test(ref)) {
    const res = await apiFetch(`/jobs/${ref}`);
    const job: { status: string; images?: string[] } = await res.json();
    if (job.status !== "completed" || !job.images?.length) {
      throw new Error(`Reference job ${ref} has no finished image (status: ${job.status})`);
    }
    return job.images[0];
  }

  const { readFile, stat } = await import("node:fs/promises");
  const { basename, resolve } = await import("node:path");
  const abs = resolve(ref.replace(/^~(?=\/)/, process.env.HOME || "~"));
  const isLocal = await stat(abs).then((st) => st.isFile(), () => false);
  if (!isLocal) return ref;

  const ext = abs.split(".").pop()?.toLowerCase() || "";
  const type = IMAGE_TYPES[ext];
  if (!type) throw new Error(`Reference ${ref} is not a supported image (png, jpg, webp, gif, bmp)`);
  const body = new FormData();
  body.append("file", new Blob([await readFile(abs)], { type }), basename(abs));
  // Multipart: fetch sets the boundary itself, so apiFetch's JSON content type must not apply.
  const res = await fetch(`${API_BASE_URL}/api/images/upload`, {
    method: "POST",
    body,
    headers: API_KEY ? { "X-API-Key": API_KEY } : {},
  });
  if (!res.ok) {
    throw new Error(`Uploading ${ref} failed: API ${res.status}: ${await res.text().catch(() => "")}`);
  }
  const uploaded: { filename: string } = await res.json();
  return uploaded.filename;
}

const QWEN_MODELS = ["qwen-image-2.1", "qwen-image-2.1-turbo", "qwen-image-2.1-uncensored"];
// Models that take reference_images: the Qwen pair (<image1>…) and P-H3-Image (<Picture 1>…)
const REFERENCE_MODELS = [...QWEN_MODELS, "p-h3-image", "ideogram-4.6"];

const server = new McpServer({
  name: "comfy-api-zimage",
  version: "1.0.0",
});

server.registerTool(
  "generate_image",
  {
    title: "Generate Image",
    description:
      'Generate an image and wait for it (up to 3 min). Goes to the private "API_generated" series. Seven models. Describe what you want rather than what you do not — on the guidance-distilled ones a negative phrase conditions toward the thing it names. z-image-turbo: fast, ~3s, the default. qwen-image-2.1: exact text rendering, transparent PNGs, ~16s. qwen-image-2.1-turbo: the same model distilled to 8 steps, same quality and features, ~7s — prefer it over qwen-image-2.1. qwen-image-2.1-uncensored: the base model with ChatR Labs\' uncensored adapter merged in, no content refusals, same features (transparent, reference_images), 35 steps at CFG 5, ~40s; use it only when the other models refuse or sanitise the subject. krea2-turbo: 12B, strong text and skin detail, ~9s. p-h3-image: Pruna\'s 33B model distilled from MiniMax H3, photorealism and editorial/film looks, short quoted text, ~3s at 1 MP and ~8s at 2048x2048 once loaded (~14s cold). ideogram-4.6: Ideogram 4.6 dev (9.3B), edit-first: precise step-by-step edits that leave the rest untouched, posters and exact typography (put the words in quotes and say where they sit; give hex codes for colours); its Magic Prompt rewrites a short prompt into the detailed caption it was trained on (set magic_prompt false to send exact copy or a JSON caption verbatim). The Qwen models also take transparent (an RGBA PNG with a real alpha channel) and reference_images (edits where <image1> is the target, e.g. "replace the background of <image1> with a beach", or try-on "the person in <image1> wearing the jacket from <image2>"). p-h3-image takes up to 8 reference_images, referred to as <Picture 1>…<Picture 8>; its edits keep the scene far better at 2048x2048 and when the prompt names what to keep ("Make it a stormy night; keep the lighthouse, island and composition the same.") — a bare "Edit <Picture 1>. …" at 1024 can re-render the whole scene. A cold model costs 10-30s to load; model_status shows what is already resident. Use get_prompt_guide for prompt tips.',
    inputSchema: {
      prompt: z
        .string()
        .describe("Text description of the image to generate"),
      model: z
        .enum(["z-image-turbo", "qwen-image-2.1", "qwen-image-2.1-turbo", "qwen-image-2.1-uncensored", "krea2-turbo", "p-h3-image", "ideogram-4.6"])
        .default("z-image-turbo")
        .describe("Which model renders it"),
      width: z
        .number()
        .int()
        .min(256)
        .max(2048)
        .default(1024)
        .describe("Image width in pixels (rounded to multiple of 16)"),
      height: z
        .number()
        .int()
        .min(256)
        .max(2048)
        .default(1024)
        .describe("Image height in pixels (rounded to multiple of 16)"),
      steps: z
        .number()
        .int()
        .min(1)
        .max(50)
        .optional()
        .describe(
          "Diffusion steps. Omit to use the model's own default (z-image 9, qwen-image-2.1 25, qwen-image-2.1-uncensored 35, the turbos and p-h3-image 8, ideogram-4.6 12), which is almost always right."
        ),
      cfg: z
        .number()
        .min(0)
        .max(20)
        .optional()
        .describe("CFG scale. Omit for the model's own (1.0 for all but qwen-image-2.1-uncensored, which samples at 5)."),
      seed: z
        .number()
        .int()
        .optional()
        .describe("Random seed for reproducibility. Omit for random."),
      transparent: z
        .boolean()
        .default(false)
        .describe(
          "Qwen models only: return an RGBA PNG with a transparent background. Describe the subject alone, e.g. \"a red fox sticker, isolated\"."
        ),
      magic_prompt: z
        .boolean()
        .default(true)
        .describe("ideogram-4.6 only: rewrite the prompt with Ideogram's Magic Prompt (default). false sends it verbatim: exact copy, hex codes, a JSON caption."),
      reference_images: z
        .array(z.string())
        .max(10)
        .optional()
        .describe(
          "Qwen models: up to 10 images to edit or draw from, referred to in the prompt as <image1>…<image10>; <image1> is the edit target. p-h3-image: up to 8, as <Picture 1>…<Picture 8>, <Picture 1> being the one edited. ideogram-4.6: up to 8, the first being the one edited (its size is kept); <image1> tags are turned into \"image 1\" for it, so either wording works; say what must not change. Each entry is a local file path (uploaded for you), a job id from an earlier generate_image, or a filename already on the server. width/height still set the output size, so match <image1>'s aspect ratio."
        ),
    },
  },
  async ({ prompt, model, width, height, steps, cfg, seed, transparent, magic_prompt, reference_images }) => {
    const refs = reference_images ?? [];
    const unsupported =
      transparent && !QWEN_MODELS.includes(model)
        ? `transparent needs a Qwen model (${QWEN_MODELS.join(", ")}), not ${model}.`
        : refs.length && !REFERENCE_MODELS.includes(model)
          ? `reference_images need a Qwen model, p-h3-image or ideogram-4.6, not ${model}.`
          : (model === "p-h3-image" || model === "ideogram-4.6") && refs.length > 8
            ? `${model} takes at most 8 reference_images.`
            : null;
    if (unsupported) {
      return { content: [{ type: "text" as const, text: unsupported }], isError: true };
    }
    let referenceNames: string[];
    try {
      referenceNames = await Promise.all(refs.map(resolveReference));
    } catch (err) {
      return {
        content: [{ type: "text" as const, text: (err as Error).message }],
        isError: true,
      };
    }
    const seriesId = await getApiGeneratedSeriesId();

    const createRes = await apiFetch("/jobs", {
      method: "POST",
      body: JSON.stringify({
        prompt,
        model,
        width,
        height,
        // Sent only when chosen: omitted, the backend applies this model's default.
        ...(steps === undefined ? {} : { steps }),
        ...(cfg === undefined ? {} : { cfg }),
        ...(model === "ideogram-4.6" ? { magic_prompt } : {}),
        seed: seed ?? null,
        ...(transparent ? { transparent } : {}),
        ...(referenceNames.length ? { reference_images: referenceNames } : {}),
        priority: 5,
        series_id: seriesId,
      }),
    });
    const job: { job_id: string } = await createRes.json();
    const jobId = job.job_id;

    const start = Date.now();
    while (Date.now() - start < POLL_TIMEOUT) {
      const statusRes = await apiFetch(`/jobs/${jobId}`);
      const status: {
        status: string;
        images?: string[];
        seed?: number;
        error?: string;
        position?: number;
      } = await statusRes.json();

      if (status.status === "completed") {
        const images = status.images || [];
        const urls = images.map((img) => `${API_BASE_URL}/outputs/${img}`);
        return {
          content: [
            {
              type: "text" as const,
              text: [
                "Image generated successfully!",
                `Job ID: ${jobId}`,
                `Status: completed`,
                `Images: ${images.join(", ")}`,
                `URLs: ${urls.join(", ")}`,
                `Seed: ${status.seed ?? "unknown"}`,
                ...(referenceNames.length ? [`References: ${referenceNames.join(", ")}`] : []),
                ...(transparent ? ["Transparent: RGBA PNG"] : []),
                `Series: API_generated (private)`,
                "",
                "Use download_image to save the image locally.",
              ].join("\n"),
            },
          ],
        };
      }

      if (status.status === "failed") {
        return {
          content: [
            {
              type: "text" as const,
              text: `Generation failed!\nJob ID: ${jobId}\nError: ${status.error || "unknown"}`,
            },
          ],
        };
      }

      if (status.status === "cancelled") {
        return {
          content: [
            {
              type: "text" as const,
              text: `Job was cancelled.\nJob ID: ${jobId}`,
            },
          ],
        };
      }

      await sleep(POLL_INTERVAL);
    }

    return {
      content: [
        {
          type: "text" as const,
          text: `Job still in progress after ${POLL_TIMEOUT / 1000}s timeout.\nJob ID: ${jobId}\nUse get_job_status to check later.`,
        },
      ],
    };
  }
);

const VIDEO_POLL_TIMEOUT = 900000; // video is minutes, not seconds

server.registerTool(
  "generate_video",
  {
    title: "Generate Video",
    description:
      'Make a video and wait for it. Image-to-video: generate_image first and pass the job id it returns. Text-to-video: omit source_job_id and describe the whole shot in the prompt. First + last frame: also pass last_source_job_id; the clip starts on the first image and ends on the second, so describe the change between them. Reference-to-video (pika-h3-flex): pass reference_images (1-9) and name them <Picture 1>… in the prompt. The clip joins the image\'s series (text- and reference-to-video: the private "API_generated"), unless series_id says otherwise. All models run 24fps and generate their own soundtrack in the same pass. Leave width, height and frames out to get each model\'s default (~5 s). pika-h3-flex (the default and preferred, best quality): Pika\'s 6-step adapter on MiniMax H3, ~42 GB of VRAM; does all four modes; 832x480 5 s takes ~45 s warm, ~60 s cold (1344x768: ~166 s); native sizes 480p and 768p; reference-to-video ~90-120 s at 832x480. ltx-2.5: 22B distilled, ~41 GB, the fastest; 1024x576 5 s in ~20 s warm, ~30 s cold; text, image and first + last frame; sides rounded down to multiples of 64; pick it when speed matters more than quality. minimax-h3: plain H3 at 20 steps, image-to-video only, ~125 s; rarely needed now. Video takes minutes; check model_status first, since loading one of these evicts whatever is resident.',
    inputSchema: {
      prompt: z
        .string()
        .describe(
          "The motion to add: what moves, the camera, the sound, dialogue in quotes. The source image settles how the scene looks; without one (text-to-video) describe the scene too."
        ),
      source_job_id: z
        .string()
        .optional()
        .describe("Job id of the image to animate, from generate_image. Omit for text-to-video (ltx-2.5 or pika-h3-flex)."),
      last_source_job_id: z
        .string()
        .optional()
        .describe("Job id of the image the clip should end on (first + last frame, ltx-2.5 or pika-h3-flex). Needs source_job_id."),
      reference_images: z
        .array(z.string())
        .min(1)
        .max(9)
        .optional()
        .describe(
          "Reference-to-video (pika-h3-flex only): 1-9 images the clip is built around (people, products, places), each a job id from generate_image, a local file path (uploaded for you) or a filename on the server. Name them in the prompt as <Picture 1>, <Picture 2>… in this order and say what each is, e.g. \"The woman in <Picture 1> rides the scooter from <Picture 2> along the coast\". Do not combine with source_job_id."
        ),
      series_id: z
        .number()
        .int()
        .optional()
        .describe("Series for the clip (series are shared with images). Omitted: the source image's series, or API_generated for text-to-video and reference-to-video."),
      model: z
        .enum(["pika-h3-flex", "ltx-2.5", "minimax-h3"])
        .default("pika-h3-flex")
        .describe("Which model renders it"),
      width: z
        .number()
        .int()
        .min(256)
        .max(1920)
        .optional()
        .describe("Video width (a multiple of 64 for LTX-2.5, 32 for H3 and Pika). Omitted: the model's default (Pika 832, LTX-2.5 1024, H3 960)."),
      height: z
        .number()
        .int()
        .min(256)
        .max(1080)
        .optional()
        .describe("Video height (a multiple of 64 for LTX-2.5, 32 for H3 and Pika). Omitted: the model's default (Pika 480, LTX-2.5 576, H3 544)."),
      frames: z
        .number()
        .int()
        .min(9)
        .max(257)
        .optional()
        .describe(
          "Frames at 24fps, rounded up to the next count the model decodes: 8n+1 for LTX-2.5, 17n+5 for H3 and Pika (5 to 15 seconds). Omitted: ~5 s (124 for Pika and H3, 121 for LTX-2.5)."
        ),
      audio: z
        .boolean()
        .default(true)
        .describe(
          "Generate a soundtrack. Every model denoises audio alongside the picture, so turning this off does not save time; it produces a silent file."
        ),
    },
  },
  async ({ prompt, source_job_id, last_source_job_id, reference_images, series_id, model, width, height, frames, audio }) => {
    const r2v = !!reference_images?.length;
    if (r2v && (source_job_id || last_source_job_id || model !== "pika-h3-flex")) {
      return {
        content: [{ type: "text" as const, text: "reference_images is its own mode: use model pika-h3-flex and leave out source_job_id and last_source_job_id." }],
        isError: true,
      };
    }
    let referenceNames: string[] = [];
    if (r2v) {
      try {
        referenceNames = await Promise.all(reference_images!.map((ref) => (JOB_ID_RE.test(ref) ? Promise.resolve(ref) : resolveReference(ref))));
      } catch (err) {
        return { content: [{ type: "text" as const, text: (err as Error).message }], isError: true };
      }
    }
    const t2v = !source_job_id && !r2v;
    if (last_source_job_id && t2v) {
      return {
        content: [
          {
            type: "text" as const,
            text: "last_source_job_id needs source_job_id: first + last frame animates from one image to another.",
          },
        ],
        isError: true,
      };
    }
    if ((t2v || last_source_job_id) && model === "minimax-h3") {
      return {
        content: [
          {
            type: "text" as const,
            text: `${t2v ? "Text-to-video" : "First + last frame"} needs ltx-2.5 or pika-h3-flex; minimax-h3 can only animate a single image.`,
          },
        ],
        isError: true,
      };
    }
    const createRes = await apiFetch("/video/jobs", {
      method: "POST",
      body: JSON.stringify({
        prompt,
        ...(r2v ? { mode: "r2v", reference_images: referenceNames }
          : t2v ? { mode: "t2v" } : last_source_job_id ? { mode: "flf", source_job_id, last_source_job_id } : { source_job_id }),
        // Image-to-video follows its image unless told otherwise; text- and reference-to-video
        // have no single image, so they land where MCP images do
        ...(series_id !== undefined ? { series_id } : t2v || r2v ? { series_id: await getApiGeneratedSeriesId() } : {}),
        model,
        // Left out, the backend uses the model's own size and ~5 s length
        ...(width !== undefined ? { width } : {}),
        ...(height !== undefined ? { height } : {}),
        ...(frames !== undefined ? { frames } : {}),
        audio,
        priority: 5,
      }),
    });
    const job: { job_id: string } = await createRes.json();
    const jobId = job.job_id;

    const start = Date.now();
    while (Date.now() - start < VIDEO_POLL_TIMEOUT) {
      const statusRes = await apiFetch(`/video/jobs/${jobId}`);
      const status: {
        status: string;
        video_filename?: string;
        error?: string;
        width?: number;
        height?: number;
        frames?: number;
      } = await statusRes.json();

      if (status.status === "completed") {
        const name = status.video_filename || "(see job)";
        return {
          content: [
            {
              type: "text" as const,
              text: [
                "Video generated.",
                `Job ID: ${jobId}`,
                `Model: ${model}${t2v ? " (text-to-video)" : r2v ? " (reference-to-video)" : last_source_job_id ? " (first + last frame)" : ""}`,
                `File: ${name}`,
                status.video_filename ? `Save it with download_image("${name}").` : "",
                status.width && status.height ? `Size: ${status.width}x${status.height}` : "",
                status.frames ?? frames ? `Frames: ${status.frames ?? frames} (~${((status.frames ?? frames)! / 24).toFixed(1)}s at 24fps)` : "",
                audio ? "" : "Silent (audio disabled)",
              ]
                .filter(Boolean)
                .join("\n"),
            },
          ],
        };
      }
      if (status.status === "failed") {
        return {
          content: [
            {
              type: "text" as const,
              text: `Video generation failed.\nJob ID: ${jobId}\nError: ${status.error || "unknown"}`,
            },
          ],
        };
      }
      if (status.status === "cancelled") {
        return {
          content: [
            { type: "text" as const, text: `Job was cancelled.\nJob ID: ${jobId}` },
          ],
        };
      }
      await sleep(POLL_INTERVAL);
    }

    return {
      content: [
        {
          type: "text" as const,
          text: `Still rendering after ${VIDEO_POLL_TIMEOUT / 1000}s.\nJob ID: ${jobId}\nCheck later with get_job_status.`,
        },
      ],
    };
  }
);

server.registerTool(
  "model_status",
  {
    title: "Model Status",
    description:
      "What is loaded on the GPU right now and how much room is left. Worth checking before a batch: a resident model starts immediately, a cold one pays a load first. Models unload themselves after 30 minutes idle, so this changes on its own.",
    inputSchema: {},
  },
  async () => {
    const res = await apiFetch("/models/status");
    const d: {
      gpu: { free_gb: number; total_gb: number };
      models: Array<{
        name: string;
        service: string;
        vram_gb: number | null;
        idle_seconds: number | null;
        in_use: boolean;
      }>;
      switchable: Array<{ id: string; loaded: boolean; estimated_gb: number | null }>;
      switchable_audio?: Array<{ id: string; loaded: boolean; estimated_gb: number | null }>;
      idle_unload_minutes: number;
    } = await res.json();

    const lines = [
      `GPU: ${d.gpu.free_gb} GB free of ${d.gpu.total_gb} GB`,
      "",
      "Image models:",
      ...d.switchable.map(
        (s) =>
          `  ${s.id.padEnd(16)} ${s.loaded ? "loaded" : `not loaded (~${s.estimated_gb} GB to load)`}`
      ),
    ];
    if (d.switchable_audio?.length) {
      lines.push("", "Audio models:", ...d.switchable_audio.map(
        (s) => `  ${s.id.padEnd(26)} ${s.loaded ? "loaded" : `not loaded (~${s.estimated_gb} GB to load)`}`));
    }
    if (d.models.length) {
      lines.push("", `Resident (${d.models.length}):`);
      for (const m of d.models) {
        const idle = m.in_use ? "in use" : `idle ${m.idle_seconds}s`;
        lines.push(
          `  ${(m.name || "").padEnd(24)} ${m.vram_gb} GB  ${idle}  [${m.service}]`
        );
      }
    }
    lines.push("", `Unloaded automatically after ${d.idle_unload_minutes} min idle.`);
    return { content: [{ type: "text" as const, text: lines.join("\n") }] };
  }
);

server.registerTool(
  "get_job_status",
  {
    title: "Get Job Status",
    description: "Check the status of an image generation job.",
    inputSchema: {
      job_id: z.string().describe("The job ID returned by generate_image"),
    },
  },
  async ({ job_id }) => {
    const res = await apiFetch(`/jobs/${job_id}`);
    const job: {
      status: string;
      images?: string[];
      seed?: number;
      error?: string;
      position?: number;
    } = await res.json();

    const lines = [`Job ID: ${job_id}`, `Status: ${job.status}`];

    if (job.status === "completed") {
      const images = job.images || [];
      const urls = images.map((img) => `${API_BASE_URL}/outputs/${img}`);
      lines.push(`Images: ${images.join(", ")}`);
      lines.push(`URLs: ${urls.join(", ")}`);
      lines.push(`Seed: ${job.seed ?? "unknown"}`);
    } else if (job.status === "failed") {
      lines.push(`Error: ${job.error || "unknown"}`);
    } else if (job.status === "pending" && job.position) {
      lines.push(`Queue position: ${job.position}`);
    } else if (job.status === "processing") {
      lines.push("Currently generating...");
    }

    return { content: [{ type: "text" as const, text: lines.join("\n") }] };
  }
);

const MESH_POLL_TIMEOUT = 900000; // a textured model takes ~1.5-3 min, more when queued

server.registerTool(
  "generate_3d",
  {
    title: "Generate 3D Model",
    description:
      'Make a textured 3D model (GLB) from one picture with TRELLIS.2 on the workstation, and wait for it. Give exactly one input: prompt (rendered to an image first with image_model, then modelled), image_job_id (an image from generate_image) or image_path (a local file, uploaded for you). One object on a plain background models best: write prompts like "A brass desk lamp with a green glass shade, single object centred, plain light grey background, soft studio light". The back is inferred, so a 3/4 view of the object helps. Defaults: 1024 detail, the surface rebuilt and reduced to ~200k faces, a 2048px texture (colour, roughness, metal), ~1.5 min once loaded plus ~5 s for a prompt\'s image, ~10 MB GLB. Loading TRELLIS.2 adds ~20 s and ~8 GB of GPU memory; jobs also wait for ~6 GB of free RAM (the texture is baked on the CPU). Models go to the image\'s series, or the private "API_generated" for prompts and files. Pass save_dir to download the GLB. With model "idol" the result is a 3D Gaussian splat (.ply) instead: seconds rather than minutes, photoreal from every angle, viewable in splat viewers, but not a mesh (no texture, faces or editing tools).',
    inputSchema: {
      prompt: z.string().optional().describe("Describe one object to render and model"),
      image_job_id: z.string().optional().describe("Job id of an image from generate_image"),
      image_path: z.string().optional().describe("Local image file (png, jpg, webp)"),
      image_model: z
        .enum(["z-image-turbo", "qwen-image-2.1", "qwen-image-2.1-turbo", "qwen-image-2.1-uncensored", "krea2-turbo", "p-h3-image", "ideogram-4.6"])
        .default("z-image-turbo")
        .describe("Model for a prompt's image"),
      resolution: z.enum(["512", "1024", "1536"]).default("1024").describe("Shape detail: 512 quickest, 1536 finest (slower)"),
      texture: z.boolean().default(true).describe("Bake a texture; false gives a plain grey mesh (~35 s)"),
      texture_size: z.union([z.literal(1024), z.literal(2048), z.literal(4096)]).default(2048),
      target_faces: z.number().int().min(5000).max(1000000).default(200000)
        .describe("Reduce the rebuilt surface to about this many faces (50k suits game props)"),
      model: z.enum(["trellis-2", "idol"]).default("trellis-2")
        .describe("trellis-2: textured mesh (GLB). idol: 3D Gaussian splat (PLY) in seconds, photoreal from any angle but not a mesh"),
      gaussians: z.number().int().min(32768).max(1048576).multipleOf(32).default(262144)
        .describe("idol only: number of Gaussians"),
      clean_input: z.boolean().default(true)
        .describe("First redraw the picture with Qwen Turbo: the object alone, complete, plain background, flat light (~10 s). Fixes sheets, scenes, harsh light"),
      multi_view: z.boolean().default(false)
        .describe("trellis-2 only: Qwen-Image-Edit-2511 draws front, left, back and right (~1 min) and the model is built from all four. Better backs for characters and figures; boxy objects can warp"),
      clean_surface: z.boolean().default(true)
        .describe("Shape-preserving simplify, smoothed shading and a baked normal map (~12 s)"),
      seed: z.number().int().optional(),
      series_id: z.number().int().optional().describe("Series for the model (and a prompt's image)"),
      save_dir: z.string().optional().describe("Local directory to save the GLB into"),
    },
  },
  async ({ prompt, image_job_id, image_path, image_model, resolution, texture, texture_size, target_faces, model, gaussians, clean_input, clean_surface, multi_view, seed, series_id, save_dir }) => {
    const inputs = [prompt, image_job_id, image_path].filter((x) => x);
    if (inputs.length !== 1) {
      return { content: [{ type: "text" as const, text: "Give exactly one of prompt, image_job_id or image_path." }], isError: true };
    }
    let source: Record<string, unknown>;
    try {
      source = prompt ? { prompt, image_model }
        : image_job_id ? { source_job_id: image_job_id }
        : { image_filename: await resolveReference(image_path!) };
    } catch (err) {
      return { content: [{ type: "text" as const, text: (err as Error).message }], isError: true };
    }
    const series = series_id ?? (image_job_id ? undefined : await getApiGeneratedSeriesId());
    const createRes = await apiFetch("/3d/jobs", {
      method: "POST",
      body: JSON.stringify({
        ...source, model, gaussians, resolution, texture, texture_size, target_faces, clean_input, clean_surface, multi_view,
        ...(seed !== undefined ? { seed } : {}),
        ...(series !== undefined ? { series_id: series } : {}),
        priority: 5,
      }),
    });
    const job: { job_id: string } = await createRes.json();
    const start = Date.now();
    while (Date.now() - start < MESH_POLL_TIMEOUT) {
      const st: {
        status: string; error?: string; glb_url?: string; glb_size?: number; source_image?: string;
        started_at?: string; completed_at?: string;
      } = await (await apiFetch(`/3d/jobs/${job.job_id}`)).json();
      if (st.status === "completed" && st.glb_url) {
        const url = `${API_BASE_URL}${st.glb_url}`;
        const lines = [
          "3D model generated.",
          `Job ID: ${job.job_id}`,
          `${st.glb_url.endsWith(".ply") ? "Splat (PLY)" : "GLB"}: ${url} (${((st.glb_size ?? 0) / 1e6).toFixed(1)} MB)`,
          st.source_image ? `Input image: ${st.source_image}` : "",
          st.started_at && st.completed_at
            ? `Modelled in ${Math.round((Date.parse(st.completed_at) - Date.parse(st.started_at)) / 1000)} s`
            : "",
        ];
        if (save_dir) {
          const { writeFile, mkdir } = await import("node:fs/promises");
          const { join, resolve } = await import("node:path");
          const dir = resolve(save_dir.replace(/^~(?=\/)/, process.env.HOME || "~"));
          await mkdir(dir, { recursive: true });
          const res = await fetch(url, { headers: API_KEY ? { "X-API-Key": API_KEY } : {} });
          if (!res.ok) throw new Error(`Download failed: ${res.status}`);
          const target = join(dir, st.glb_url.split("/").pop()!);
          await writeFile(target, Buffer.from(await res.arrayBuffer()));
          lines.push(`Saved to: ${target}`);
        }
        return { content: [{ type: "text" as const, text: lines.filter(Boolean).join("\n") }] };
      }
      if (st.status === "failed" || st.status === "cancelled") {
        return { content: [{ type: "text" as const, text: `3D model ${st.status}.\nJob ID: ${job.job_id}\nError: ${st.error ?? "unknown"}` }], isError: true };
      }
      await sleep(3000);
    }
    return { content: [{ type: "text" as const, text: `Still modelling after ${MESH_POLL_TIMEOUT / 60000} min.\nJob ID: ${job.job_id}\nIt keeps running; it will appear on the /3d page.` }] };
  }
);

const AUDIO_POLL_TIMEOUT = 900000; // seconds once loaded; longer when a model loads or jobs queue

interface AudioJob {
  job_id: string; status: string; task: string; model: string; error?: string; audio_url?: string;
  duration?: number; run_seconds?: number; seed?: number; parts_total?: number; result_text?: string; result_language?: string;
  segments?: Array<{ start: number; end: number; text: string }>;
}

/** An audio input: a job id reuses that job's clip, anything else is a local file to upload. */
async function resolveAudio(ref: string): Promise<Record<string, string>> {
  if (JOB_ID_RE.test(ref)) return { source_job_id: ref };
  const { readFile } = await import("node:fs/promises");
  const { basename, resolve } = await import("node:path");
  const abs = resolve(ref.replace(/^~(?=\/)/, process.env.HOME || "~"));
  const body = new FormData();
  body.append("file", new Blob([await readFile(abs)]), basename(abs));
  const res = await fetch(`${API_BASE_URL}/audio/upload`, {
    method: "POST",
    body,
    headers: API_KEY ? { "X-API-Key": API_KEY } : {},
  });
  if (!res.ok) throw new Error(`Uploading ${ref} failed: API ${res.status}: ${await res.text().catch(() => "")}`);
  return { audio_filename: ((await res.json()) as { filename: string }).filename, audio_name: basename(abs) };
}

/** Queue an audio job and wait for it. Throws with the job's own error when it fails. */
async function runAudioJob(body: Record<string, unknown>): Promise<AudioJob> {
  const created: AudioJob = await (
    await apiFetch("/audio/jobs", { method: "POST", body: JSON.stringify({ priority: 5, ...body }) })
  ).json();
  const start = Date.now();
  while (Date.now() - start < AUDIO_POLL_TIMEOUT) {
    const job: AudioJob = await (await apiFetch(`/audio/jobs/${created.job_id}`)).json();
    if (job.status === "completed") return job;
    if (job.status === "failed") throw new Error(`Audio job ${job.job_id} failed: ${job.error ?? "unknown"}`);
    await sleep(1000);
  }
  throw new Error(`Audio job ${created.job_id} is still running; it will appear on the /audio page.`);
}

server.registerTool(
  "list_audio_models",
  {
    title: "List Audio Models",
    description:
      "The local audio models by task (tts = text to speech, stt = transcription, music, sfx = sound effects), with each one's licence, length limits and the exact params generate_audio and transcribe_audio accept (voices, languages, tempo, steps). Read this before passing params.",
    inputSchema: { task: z.enum(["tts", "stt", "music", "sfx"]).optional() },
  },
  async ({ task }) => {
    const d: {
      defaults: Record<string, string>;
      models: Array<{
        id: string; label: string; tasks: string[]; summary: string; licence: string; vram_gb: number;
        reference?: string; lyrics?: boolean; max_chars?: number; duration?: { min: number; max: number; default: number };
        params: Array<{ key: string; type: string; default: unknown; min?: number; max?: number; options?: Array<{ value: string; label: string }> }>;
      }>;
    } = await (await apiFetch("/audio/models")).json();
    const lines: string[] = [];
    for (const m of d.models.filter((x) => !task || x.tasks.includes(task))) {
      const isDefault = m.tasks.filter((t) => d.defaults[t] === m.id);
      lines.push(`${m.id} (${m.tasks.join(", ")}${isDefault.length ? `; default for ${isDefault.join(", ")}` : ""}) - ${m.summary}`);
      lines.push(`  licence: ${m.licence}; ${m.vram_gb ? `~${m.vram_gb} GB` : "runs on the CPU"}`);
      if (m.duration) lines.push(`  duration: ${m.duration.min}-${m.duration.max} s, default ${m.duration.default}`);
      if (m.max_chars) lines.push(`  text: up to ${m.max_chars} characters`);
      if (m.reference) lines.push("  takes voice_sample");
      if (m.lyrics) lines.push("  takes lyrics");
      for (const p of m.params) {
        const range = p.options ? p.options.map((o) => (o.value === "" ? '""' : o.value)).join(" | ") : p.type === "number" ? `${p.min}-${p.max}` : p.type;
        lines.push(`  params.${p.key}: ${range} (default ${JSON.stringify(p.default)})`);
      }
      lines.push("");
    }
    return { content: [{ type: "text" as const, text: lines.join("\n").trim() }] };
  }
);

server.registerTool(
  "generate_audio",
  {
    title: "Generate Audio",
    description:
      'Make speech, music or a sound effect with a local model on the workstation, and wait for it. task "tts" reads prompt aloud: kokoro (default, instant, English and a few others), supertonic-3 (Croatian and 30 more languages, ten fixed voices, commercial use allowed), omnivoice (Croatian and 600+ languages, designed or cloned voices, non-commercial licence), zonos3-mini (character voices or cloning, 43 languages, no Croatian), vits-hr (plain Croatian). task "music": ace-step-1.5 (default; songs with sung lyrics, or instrumental without lyrics) or stable-audio-3-medium (instrumental). task "sfx": stable-audio-3-small-sfx (default) or stable-audio-3-medium; describe one sound and where it happens. For music describe genre, mood, instruments and voice. Call list_audio_models for voices and params, list_voices for voices the user saved. Clips are levelled to the same loudness, and silence at the end is cut, so music can come out a little shorter than asked. Clips go to the private "API_generated audio" series unless series_id is given. Pass save_dir to download the file. Clone a voice only with that person\'s permission.',
    inputSchema: {
      task: z.enum(["tts", "music", "sfx"]),
      prompt: z.string().describe("tts: the exact words to say, up to 60,000 characters (about 70 minutes). A long text is spoken in parts with one voice and joined; blank lines give a longer pause, [pause 2] two seconds of quiet. music, sfx: a description of the sound"),
      model: z.string().optional().describe("Model id from list_audio_models; default depends on the task"),
      lyrics: z.string().optional().describe("ace-step-1.5 only: lyrics with [Verse] / [Chorus] tags; omit for an instrumental"),
      duration: z.number().optional().describe("music, sfx: length in seconds"),
      voice: z.string().optional()
        .describe("omnivoice (used when no model is given), zonos3-mini: speak with a saved voice, by name (list_voices)"),
      voice_sample: z.string().optional()
        .describe("zonos3-mini, omnivoice: clone this voice. A local audio file (5-15 s of clear speech) or an audio job id"),
      voice_sample_text: z.string().optional().describe("omnivoice: what the sample says; transcribed for you when omitted"),
      params: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])).optional()
        .describe('Model settings from list_audio_models, e.g. {"voice":"bf_emma"} or {"bpm":90,"language":"hr"}'),
      seed: z.number().int().optional(),
      format: z.enum(["mp3", "flac"]).default("mp3"),
      series_id: z.number().int().optional(),
      save_dir: z.string().optional().describe("Local directory to save the clip into"),
    },
  },
  async ({ task, prompt, model, lyrics, duration, voice, voice_sample, voice_sample_text, params, seed, format, series_id, save_dir }) => {
    try {
      const job = await runAudioJob({
        task, prompt, format,
        ...(model ? { model } : {}),
        ...(lyrics ? { lyrics } : {}),
        ...(duration !== undefined ? { duration } : {}),
        ...(voice ? { voice } : {}),
        ...(voice_sample ? await resolveAudio(voice_sample) : {}),
        ...(voice_sample_text ? { reference_text: voice_sample_text } : {}),
        ...(params ? { params } : {}),
        ...(seed !== undefined ? { seed } : {}),
        series_id: series_id ?? (await getApiGeneratedSeriesId()),
      });
      const url = `${API_BASE_URL}${job.audio_url}`;
      const lines = [
        "Audio generated.",
        `Job ID: ${job.job_id}`,
        `Model: ${job.model}, seed ${job.seed}`,
        `File: ${url} (${job.duration?.toFixed(1)} s)`,
        job.run_seconds != null ? `Made in ${job.run_seconds} s` : "",
        job.parts_total ? `Spoken in ${job.parts_total} parts; any one can be redone on the /audio page` : "",
      ];
      if (save_dir) {
        const { writeFile, mkdir } = await import("node:fs/promises");
        const { join, resolve } = await import("node:path");
        const dir = resolve(save_dir.replace(/^~(?=\/)/, process.env.HOME || "~"));
        await mkdir(dir, { recursive: true });
        const res = await fetch(url, { headers: API_KEY ? { "X-API-Key": API_KEY } : {} });
        if (!res.ok) throw new Error(`Download failed: ${res.status}`);
        const target = join(dir, job.audio_url!.split("/").pop()!);
        await writeFile(target, Buffer.from(await res.arrayBuffer()));
        lines.push(`Saved to: ${target}`);
      }
      return { content: [{ type: "text" as const, text: lines.filter(Boolean).join("\n") }] };
    } catch (err) {
      return { content: [{ type: "text" as const, text: (err as Error).message }], isError: true };
    }
  }
);

server.registerTool(
  "add_sound_to_video",
  {
    title: "Add Sound to Video",
    description:
      "Lay one or more sounds over a finished video: a voice-over, music, effects, or all of them together. Make the video with generate_video and the sounds with generate_audio first, then pass their job ids; a sound may also be a local audio file. The result is a new clip in the same series, ready in a second or two; the original is kept and its picture is not re-encoded. The video's own sound stays underneath unless original_volume is 0 (0.3 is a good level under a voice-over; 0.3-0.5 for music under speech). A sound longer than the video is cut at its end with a short fade, unless hold_last_frame is true.",
    inputSchema: {
      video_job_id: z.string().describe("Job id of a finished video, from generate_video or an earlier add_sound_to_video"),
      sounds: z
        .array(
          z.object({
            audio: z.string().describe("An audio job id from generate_audio, or a local audio file"),
            start: z.number().min(0).max(600).default(0).describe("Seconds into the video"),
            volume: z.number().min(0).max(2).default(1),
            fade_in: z.number().min(0).max(30).default(0).describe("Seconds"),
            fade_out: z.number().min(0).max(30).default(0).describe("Seconds"),
            loop: z.boolean().default(false).describe("Repeat until the video ends"),
          })
        )
        .min(1)
        .max(8),
      original_volume: z.number().min(0).max(2).default(1).describe("The video's own sound; 0 replaces it"),
      hold_last_frame: z.boolean().default(false).describe("Hold the last frame until the longest sound ends (at most 60 s more)"),
      series_id: z.number().int().optional().describe("Omitted: the video's own series"),
    },
  },
  async ({ video_job_id, sounds, original_volume, hold_last_frame, series_id }) => {
    try {
      const layers = await Promise.all(
        sounds.map(async ({ audio, ...rest }) => {
          const source = await resolveAudio(audio);
          return { ...rest, ...(source.source_job_id ? { audio_job_id: source.source_job_id } : { audio_filename: source.audio_filename }) };
        })
      );
      const res = await apiFetch(`/video/jobs/${encodeURIComponent(video_job_id)}/sound`, {
        method: "POST",
        body: JSON.stringify({ layers, original_volume, hold_last_frame, ...(series_id !== undefined ? { series_id } : {}) }),
      });
      const clip = (await res.json()) as { job_id: string; video_filename: string; frames: number };
      const text = [
        "Sound added; saved as a new clip.",
        `Job ID: ${clip.job_id}`,
        `File: ${clip.video_filename} (${(clip.frames / 24).toFixed(1)} s)`,
        `Save it with download_image("${clip.video_filename}").`,
      ].join("\n");
      return { content: [{ type: "text" as const, text }] };
    } catch (err) {
      return { content: [{ type: "text" as const, text: (err as Error).message }], isError: true };
    }
  }
);

interface SavedVoice { voice_id: string; name: string; duration: number; reference_text: string | null }

server.registerTool(
  "list_voices",
  {
    title: "List Saved Voices",
    description: "Voices saved under a name on the /audio page or with save_voice, for generate_audio's voice. Private ones are not listed.",
    inputSchema: {},
  },
  async () => {
    const voices: SavedVoice[] = await (await apiFetch("/audio/voices")).json();
    const text = voices.map((v) => `${v.name} (${v.duration.toFixed(1)} s sample${v.reference_text ? `: "${v.reference_text}"` : ""})`).join("\n");
    return { content: [{ type: "text" as const, text: text || "No saved voices yet; save_voice keeps one." }] };
  }
);

server.registerTool(
  "save_voice",
  {
    title: "Save Voice",
    description:
      "Keep a voice under a name so generate_audio can speak with it again (voice). From a local recording, or from the job id of a speech clip, such as one omnivoice designed. 5-15 seconds of clear speech from one person; a longer one is cut at a pause. Only with that person's permission.",
    inputSchema: {
      name: z.string().min(1).max(60),
      audio: z.string().describe("Local audio or video file, or the job id of a speech clip"),
      text: z.string().optional().describe("What the recording says; transcribed when first needed if omitted"),
    },
  },
  async ({ name, audio, text }) => {
    try {
      const { audio_name: _unused, ...source } = await resolveAudio(audio);
      const v: SavedVoice = await (
        await apiFetch("/audio/voices", { method: "POST", body: JSON.stringify({ name, ...source, ...(text ? { reference_text: text } : {}) }) })
      ).json();
      return { content: [{ type: "text" as const, text: `Saved the voice "${v.name}" (${v.duration.toFixed(1)} s). Use it with generate_audio, voice: "${v.name}".` }] };
    } catch (err) {
      return { content: [{ type: "text" as const, text: (err as Error).message }], isError: true };
    }
  }
);

server.registerTool(
  "transcribe_audio",
  {
    title: "Transcribe Audio",
    description:
      "Turn speech into text with a local model on the workstation. Input: a local audio or video file, or the job id of a clip from generate_audio. Models: whisper-large-v3-turbo (default, 99 languages with Croatian), parakeet-v3 (smallest, 25 European languages with Croatian), cohere-transcribe-2 (14 languages, no Croatian). Returns the text, and timed segments when timestamps is true.",
    inputSchema: {
      audio: z.string().describe("Local audio or video file, or an audio job id"),
      model: z.enum(["whisper-large-v3-turbo", "parakeet-v3", "cohere-transcribe-2"]).default("whisper-large-v3-turbo"),
      language: z.string().optional().describe('Language code such as "hr" or "en"; detected when omitted. Not for parakeet-v3'),
      timestamps: z.boolean().default(false).describe("Also list the segments with their times"),
      series_id: z.number().int().optional(),
    },
  },
  async ({ audio, model, language, timestamps, series_id }) => {
    try {
      const job = await runAudioJob({
        task: "stt", model,
        ...(await resolveAudio(audio)),
        ...(language ? { params: { language } } : {}),
        series_id: series_id ?? (await getApiGeneratedSeriesId()),
      });
      const lines = [
        `Job ID: ${job.job_id} (${job.model}${job.result_language ? `, ${job.result_language}` : ""}, ${job.duration?.toFixed(1)} s of audio)`,
        "",
        job.result_text || "(no speech found)",
      ];
      if (timestamps && job.segments?.length) {
        lines.push("", ...job.segments.map((s) => `[${s.start.toFixed(2)}-${s.end.toFixed(2)}] ${s.text}`));
      }
      return { content: [{ type: "text" as const, text: lines.join("\n") }] };
    } catch (err) {
      return { content: [{ type: "text" as const, text: (err as Error).message }], isError: true };
    }
  }
);

server.registerTool(
  "download_image",
  {
    title: "Download Image or Video",
    description:
      "Download a generated image or video and save it locally. Video filenames (.mp4/.webm/.mov, from generate_video) are fetched from the video store; everything else from image outputs.",
    inputSchema: {
      filename: z
        .string()
        .describe(
          'Filename from generate_image, run_pipeline or generate_video results (e.g. "job-abc12345_def67890.jpg", "h3-32b0fdac.mp4")'
        ),
      save_path: z
        .string()
        .optional()
        .describe(
          "Local path to save the file. Defaults to current directory with original filename."
        ),
    },
  },
  async ({ filename, save_path }) => {
    const { writeFile, mkdir } = await import("node:fs/promises");
    const { dirname, resolve, join } = await import("node:path");

    const target = save_path || join(process.cwd(), filename);
    const absPath = resolve(target);
    await mkdir(dirname(absPath), { recursive: true });

    // Videos live in a separate store: /outputs 404s for them.
    const isVideo = /\.(mp4|webm|mov)$/i.test(filename);
    const path = isVideo ? `/video/download/${filename}` : `/outputs/${filename}`;
    const res = await fetch(`${API_BASE_URL}${path}`, {
      headers: API_KEY ? { "X-API-Key": API_KEY } : {},
    });
    if (!res.ok) throw new Error(`Download failed: ${res.status} (${path})`);
    const buffer = Buffer.from(await res.arrayBuffer());
    await writeFile(absPath, buffer);

    const sizeKb = (buffer.length / 1024).toFixed(1);
    return {
      content: [
        {
          type: "text" as const,
          text: `${isVideo ? "Video" : "Image"} saved to: ${absPath} (${sizeKb} KB)`,
        },
      ],
    };
  }
);

server.registerTool(
  "remove_background",
  {
    title: "Remove Background",
    description:
      "Remove the background from a local image and save a transparent RGBA PNG. Sends the image to the ComfyUI API for background removal.",
    inputSchema: {
      image_path: z
        .string()
        .describe("Path to the local input image (PNG/JPG/WebP)"),
      output_path: z
        .string()
        .optional()
        .describe(
          'Where to save the result. Defaults to "<input>_nobg.png" next to the input.'
        ),
      model: z
        .enum([
          "u2net",
          "u2netp",
          "u2net_human_seg",
          "isnet-general-use",
          "isnet-anime",
          "silueta",
        ])
        .default("u2net")
        .describe(
          "Background-removal model: u2net (general), u2netp (lighter/faster), u2net_human_seg (people), isnet-general-use (higher quality), isnet-anime, silueta (portraits)"
        ),
      alpha_matting: z
        .boolean()
        .default(false)
        .describe("Enable alpha matting for cleaner edges (slower)"),
    },
  },
  async ({ image_path, output_path, model, alpha_matting }) => {
    const { readFile, writeFile, mkdir } = await import("node:fs/promises");
    const { dirname, resolve } = await import("node:path");

    const inputAbs = resolve(image_path);
    const imageB64 = (await readFile(inputAbs)).toString("base64");

    const outTarget =
      output_path || inputAbs.replace(/\.[^./\\]+$/, "") + "_nobg.png";
    const outAbs = resolve(outTarget);
    await mkdir(dirname(outAbs), { recursive: true });

    const res = await apiFetch("/api/rmbg/remove", {
      method: "POST",
      body: JSON.stringify({ image: imageB64, model, alpha_matting }),
    });
    const data: { image: string; inference_time_ms?: number } =
      await res.json();

    const b64 = data.image.replace(/^data:[^,]+,/, "");
    const buffer = Buffer.from(b64, "base64");
    await writeFile(outAbs, buffer);

    const sizeKb = (buffer.length / 1024).toFixed(1);
    return {
      content: [
        {
          type: "text" as const,
          text: [
            "Background removed!",
            `Input: ${inputAbs}`,
            `Output: ${outAbs} (${sizeKb} KB, model=${model})`,
            `Inference: ${(data.inference_time_ms ?? 0).toFixed(0)}ms`,
          ].join("\n"),
        },
      ],
    };
  }
);

server.registerTool(
  "get_prompt_guide",
  {
    title: "Get Prompt Guide",
    description:
      "Get the Z-Image Turbo prompt guide with tips for writing effective prompts. Includes structure, sections, quality constraints, and examples.",
    inputSchema: {},
  },
  async () => {
    const res = await apiFetch("/api/prompt-guide");
    const data: { guide: string } = await res.json();
    return { content: [{ type: "text" as const, text: data.guide }] };
  }
);

// --- Pipelines (callable node-graph workflows) ---

interface PipelineSummary {
  id: number;
  name: string;
}

async function resolvePipeline(pipeline: string): Promise<PipelineSummary> {
  const res = await apiFetch("/pipelines");
  const list: PipelineSummary[] = await res.json();
  const s = String(pipeline).trim();
  const found =
    (/^\d+$/.test(s) ? list.find((p) => p.id === Number(s)) : undefined) ??
    list.find((p) => p.name === s) ??
    list.find((p) => p.name.toLowerCase() === s.toLowerCase());
  if (!found) throw new Error(`pipeline not found: ${pipeline}`);
  return found;
}

server.registerTool(
  "list_pipelines",
  {
    title: "List Pipelines",
    description: "List saved pipelines (node-graph workflows) that can be run via run_pipeline.",
    inputSchema: {},
  },
  async () => {
    const res = await apiFetch("/pipelines");
    const list: PipelineSummary[] = await res.json();
    const text = list.length
      ? list.map((p) => `#${p.id}  ${p.name}`).join("\n")
      : "No saved pipelines.";
    return { content: [{ type: "text" as const, text }] };
  }
);

server.registerTool(
  "get_pipeline_params",
  {
    title: "Get Pipeline Parameters",
    description:
      "List a pipeline's parameters (name, type, default) so you know what inputs run_pipeline accepts.",
    inputSchema: { pipeline: z.string().describe("Pipeline name or numeric id") },
  },
  async ({ pipeline }) => {
    const { id, name } = await resolvePipeline(pipeline);
    const res = await apiFetch(`/pipelines/${id}/params`);
    const data: { params: Array<{ name: string; type: string; default?: unknown }> } =
      await res.json();
    const params = data.params ?? [];
    const text = params.length
      ? params
          .map(
            (p) =>
              `- ${p.name} (${p.type})${
                p.default != null && p.default !== "" ? ` default=${JSON.stringify(p.default)}` : ""
              }`
          )
          .join("\n")
      : "(no parameters)";
    return {
      content: [{ type: "text" as const, text: `Pipeline "${name}" (#${id}) parameters:\n${text}` }],
    };
  }
);

server.registerTool(
  "run_pipeline",
  {
    title: "Run Pipeline",
    description:
      "Run a saved pipeline with named inputs (text/number/image base64). Runs synchronously and returns the output image filename(s)/text. Use download_image(filename) to save an output image.",
    inputSchema: {
      pipeline: z.string().describe("Pipeline name or numeric id"),
      inputs: z
        .record(z.any())
        .optional()
        .describe('Parameter values, e.g. {"tile": "bathroom"} (see get_pipeline_params)'),
    },
  },
  async ({ pipeline, inputs }) => {
    const { id, name } = await resolvePipeline(pipeline);
    const res = await apiFetch(`/pipelines/${id}/run`, {
      method: "POST",
      body: JSON.stringify({ inputs: inputs ?? {}, wait: true }),
    });
    const data: {
      status: string;
      error?: string;
      outputs?: Array<{
        type?: string;
        status?: string;
        image?: string;
        video?: string;
        text?: string;
        error?: string;
      }>;
    } = await res.json();

    if (data.status !== "completed") {
      return {
        content: [
          { type: "text" as const, text: `Pipeline "${name}" run ${data.status}: ${data.error ?? "unknown error"}` },
        ],
      };
    }

    const lines = (data.outputs ?? []).map((o) => {
      if (o.image) return `image: ${o.image}  →  download_image("${o.image}")`;
      if (o.video) return `video: ${o.video}`;
      if (o.text != null) return `text: ${o.text}`;
      return `${o.type ?? "node"}: ${o.status ?? ""}`;
    });
    return {
      content: [
        {
          type: "text" as const,
          text: `Ran "${name}" (#${id}) — completed.\nOutputs:\n${lines.join("\n") || "(none)"}`,
        },
      ],
    };
  }
);

// ============== Blender ==============
// Scripts run headless on the workstation's Blender 4.2 (the blender service behind
// comfy-api), so a laptop with no Blender gets renders and 3D exports.

interface BlenderArtifact {
  name: string;
  size: number;
  url: string;
}

interface BlenderJob {
  job_id: string;
  status: string;
  title: string;
  run_status: string | null;
  duration: number | null;
  output: string | null;
  error: string | null;
  traceback: string | null;
  log_tail: string | null;
  artifacts: BlenderArtifact[];
  position: number | null;
}

const BLENDER_INLINE_IMAGE_MAX = 3 * 1024 * 1024;
const BLENDER_OUTPUT_TAIL = 6000;

async function fetchBlenderFile(a: BlenderArtifact): Promise<Buffer> {
  const res = await fetch(`${API_BASE_URL}${a.url}`, {
    headers: API_KEY ? { "X-API-Key": API_KEY } : {},
  });
  if (!res.ok) throw new Error(`Download of ${a.name} failed: ${res.status}`);
  return Buffer.from(await res.arrayBuffer());
}

async function blenderResult(job: BlenderJob, saveDir?: string, returnImage = true) {
  const content: Array<
    | { type: "text"; text: string }
    | { type: "image"; data: string; mimeType: string }
  > = [];
  const lines: string[] = [];

  if (job.status === "pending" || job.status === "processing") {
    lines.push(
      `Blender job ${job.job_id} is ${job.status}${job.position ? ` (queue #${job.position})` : ""}.`,
      "Check again with blender_job_status."
    );
    return { content: [{ type: "text" as const, text: lines.join("\n") }] };
  }

  const ok = job.status === "completed";
  lines.push(
    `${ok ? "OK" : job.run_status === "timeout" ? "TIMEOUT" : "ERROR"} — Blender job ${job.job_id}` +
      (job.duration != null ? ` (${job.duration.toFixed(1)}s)` : "")
  );
  if (job.error) lines.push(`Error: ${job.error}`);
  if (job.traceback) lines.push("", "Traceback:", job.traceback.trimEnd());
  if (!job.traceback && job.log_tail) lines.push("", "Blender log (tail):", job.log_tail.trimEnd());
  if (job.output) {
    const out = job.output.length > BLENDER_OUTPUT_TAIL
      ? "…" + job.output.slice(-BLENDER_OUTPUT_TAIL)
      : job.output;
    lines.push("", "Output:", out.trimEnd());
  }

  if (job.artifacts.length) {
    lines.push("", "Files:");
    let saved: string | null = null;
    if (saveDir) {
      const { writeFile, mkdir } = await import("node:fs/promises");
      const { resolve, join, dirname } = await import("node:path");
      saved = resolve(saveDir);
      for (const a of job.artifacts) {
        const target = join(saved, a.name);
        await mkdir(dirname(target), { recursive: true });
        await writeFile(target, await fetchBlenderFile(a));
      }
    }
    for (const a of job.artifacts) {
      lines.push(`  ${a.name} (${(a.size / 1024).toFixed(0)} KB)  ${API_BASE_URL}${a.url}`);
    }
    if (saved) lines.push(`Saved to ${saved}`);
  }

  content.push({ type: "text", text: lines.join("\n") });

  // Showing the render back is what lets the model judge and improve it.
  const image = returnImage
    ? job.artifacts.find((a) => /\.(png|jpe?g|webp)$/i.test(a.name) && a.size <= BLENDER_INLINE_IMAGE_MAX)
    : undefined;
  if (image) {
    const ext = image.name.split(".").pop()!.toLowerCase();
    const mimeType = ext === "png" ? "image/png" : ext === "webp" ? "image/webp" : "image/jpeg";
    content.push({ type: "image", data: (await fetchBlenderFile(image)).toString("base64"), mimeType });
  }
  return { content };
}

server.registerTool(
  "blender_guide",
  {
    title: "Blender Guide",
    description:
      "The rules and the `bh` helper reference for blender_run scripts (Blender 4.2, headless, CPU). Read it once before writing your first Blender script in a session.",
    inputSchema: {},
  },
  async () => {
    const res = await apiFetch("/blender/guide");
    return { content: [{ type: "text" as const, text: await res.text() }] };
  }
);

server.registerTool(
  "blender_run",
  {
    title: "Run Blender Script",
    description: [
      "Run a Python (bpy) script in headless Blender 4.2 LTS on the workstation and wait for it. Returns prints, a traceback with your script's line numbers on failure, the files written, and the first render as an image so you can judge and refine it. Read blender_guide first.",
      "Each run is a fresh Blender with the factory scene; `bpy`, `bh`, `mathutils`, `math` are preloaded; relative paths become downloadable files; continue earlier work with bh.save() then bh.load('blender/<job_id>/scene.blend').",
      "Rules: (1) 4.x Principled names only (`Specular IOR Level`, `Transmission Weight`, `Emission Color`, `Coat Weight`…) — or use bh.material(color, roughness=, metallic=, transmission=, emission=…). (2) No viewport: view3d operators fail poll(); aim with bh.frame()/bh.look_at(). (3) CPU only: render with Cycles via bh.render(); EEVEE is ~20x slower here. (4) Always set samples (default would be 4096): 16–32 to iterate, 64–128 for finals.",
      "Quick product shot: build meshes → bh.studio() → bh.frame() → bh.render('render.png'). Cost ≈ 1s + render time.",
    ].join("\n"),
    inputSchema: {
      script: z.string().describe("Python source using bpy and bh"),
      timeout: z
        .number()
        .int()
        .min(5)
        .max(3600)
        .default(300)
        .describe("Seconds before the run is killed; partial prints are still returned"),
      title: z
        .string()
        .optional()
        .describe("Label shown on the comfy-api /blender page (default: the script's first # comment)"),
      save_dir: z
        .string()
        .optional()
        .describe("Local directory to download every produced file into"),
      return_image: z
        .boolean()
        .default(true)
        .describe("Attach the first rendered image (≤3 MB) to the result"),
    },
  },
  async ({ script, timeout, title, save_dir, return_image }) => {
    const createRes = await apiFetch("/blender/jobs", {
      method: "POST",
      body: JSON.stringify({ script, timeout, title, source: "mcp" }),
    });
    let job: BlenderJob = await createRes.json();
    // Wait out the script's own timeout plus queueing slack, then hand back the job id.
    const deadline = Date.now() + Math.min(timeout * 1000 + 120000, VIDEO_POLL_TIMEOUT);
    while ((job.status === "pending" || job.status === "processing") && Date.now() < deadline) {
      await sleep(job.status === "pending" ? POLL_INTERVAL : 1000);
      job = await (await apiFetch(`/blender/jobs/${job.job_id}`)).json();
    }
    return blenderResult(job, save_dir, return_image);
  }
);

server.registerTool(
  "blender_job_status",
  {
    title: "Blender Job Status",
    description:
      "Result of a Blender job by id — for a long render blender_run stopped waiting on, or to re-download files.",
    inputSchema: {
      job_id: z.string().describe('Blender job id, e.g. "bl-12decade0073"'),
      save_dir: z.string().optional().describe("Local directory to download the job's files into"),
      return_image: z.boolean().default(true).describe("Attach the first rendered image (≤3 MB)"),
    },
  },
  async ({ job_id, save_dir, return_image }) => {
    const job: BlenderJob = await (await apiFetch(`/blender/jobs/${job_id}`)).json();
    return blenderResult(job, save_dir, return_image);
  }
);

server.registerTool(
  "clone_image",
  {
    title: "Clone Image",
    description:
      'Describe an image and write a z-image-turbo prompt that recreates it, using the workstation\'s vision model (Qwen3.8 on llama-server). Give image_url (any public http(s) image; the server downloads it, private/LAN addresses are refused) or image_path (a local file, uploaded for you). Returns a factual description, the recreation prompt and a size matching the source\'s aspect ratio (~1 MP); ~10-20 s. With rounds (1-3) it also refines: each round renders the current prompt with z-image-turbo at a fixed seed (into the private "API_generated" series unless series_id is given), the vision model scores the likeness 1-10, lists the differences and rewrites the prompt. The closest round is reported with its job id. Each round ~20 s.',
    inputSchema: {
      image_url: z.string().url().optional().describe("A public http(s) image URL"),
      image_path: z.string().optional().describe("A local image file to upload"),
      rounds: z.number().int().min(0).max(3).default(0).describe("Refine rounds (render, compare, rewrite); 0 = describe only"),
      series_id: z.number().int().optional().describe("Series for refine renders; default API_generated"),
    },
  },
  async ({ image_url, image_path, rounds, series_id }) => {
    if (!!image_url === !!image_path) {
      return { content: [{ type: "text" as const, text: "Give exactly one of image_url or image_path." }], isError: true };
    }
    const body = image_url ? { image_url } : { image_filename: await resolveReference(image_path!) };
    const res = await apiFetch("/api/clone-image", { method: "POST", body: JSON.stringify(body) });
    const r: {
      source_filename: string; source_width: number; source_height: number; description: string;
      prompt: string; width: number; height: number; seconds: number;
    } = await res.json();
    const lines = [
      `Source ${r.source_width}x${r.source_height} (saved as ${r.source_filename}), analysed in ${r.seconds}s.`,
      "", "Description:", r.description, "", `Prompt (render at ${r.width}x${r.height}):`, r.prompt,
    ];
    if (rounds > 0) {
      const series = series_id ?? (await getApiGeneratedSeriesId());
      const seed = Math.floor(Math.random() * 2 ** 31);
      let current = r.prompt;
      const done: { round: number; jobId: string; image: string; score: number | null; differences: string[]; prompt: string }[] = [];
      for (let n = 1; n <= rounds; n++) {
        const created = await apiFetch("/jobs", {
          method: "POST",
          body: JSON.stringify({ prompt: current, model: "z-image-turbo", width: r.width, height: r.height,
                                 seed, series_id: series, priority: 5 }),
        });
        const { job_id } = (await created.json()) as { job_id: string };
        let job: { status: string; images?: string[]; error?: string } = { status: "pending" };
        for (let t = 0; t < 120 && !["completed", "failed", "cancelled"].includes(job.status); t++) {
          await sleep(2000);
          job = await (await apiFetch(`/jobs/${job_id}`)).json();
        }
        if (job.status !== "completed" || !job.images?.length) {
          lines.push("", `Round ${n}: render ${job.status}${job.error ? `: ${job.error}` : ""}; stopped.`);
          break;
        }
        const cmp: { score: number | null; differences: string[]; prompt: string } = await (await apiFetch(
          "/api/clone-image/compare",
          { method: "POST", body: JSON.stringify({ source_filename: r.source_filename, attempt_job_id: job_id, prompt: current }) },
        )).json();
        done.push({ round: n, jobId: job_id, image: job.images[0], score: cmp.score, differences: cmp.differences, prompt: current });
        current = cmp.prompt;
      }
      if (done.length) {
        // Ties go to the later round: it carries more corrections
        const best = done.reduce((b, d) => ((d.score ?? 0) >= (b.score ?? 0) ? d : b), done[0]);
        lines.push("", "Refine rounds (z-image-turbo, seed " + seed + "):");
        for (const d of done) {
          lines.push(`- Round ${d.round}: likeness ${d.score ?? "?"}/10, job ${d.jobId} (${API_BASE_URL}/outputs/${d.image})`);
          for (const diff of d.differences.slice(0, 4)) lines.push(`    · ${diff}`);
        }
        lines.push("", `Closest: round ${best.round} (${best.score ?? "?"}/10), job ${best.jobId}. Its prompt:`, best.prompt,
                   "", "Next suggested prompt (not rendered yet):", current);
      }
    }
    return { content: [{ type: "text" as const, text: lines.join("\n") }] };
  },
);

async function main() {
  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error("comfy-api-zimage MCP server started");
}

main().catch((err) => {
  console.error("Fatal error:", err);
  process.exit(1);
});
