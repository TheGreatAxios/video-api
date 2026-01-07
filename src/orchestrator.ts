import Replicate from 'replicate';

export interface ChainConfig {
  prompt: string;
  duration: number;
  models: string[];
  style: string;
  quality: string;
}

export interface ChainResult {
  videoUrl: string;
  intermediateSteps: ChainStep[];
  metadata: {
    modelsUsed: string[];
    totalDuration: number;
    resolution: string;
    fps: number;
  };
}

export interface ChainStep {
  model: string;
  output: string;
  duration: number;
  timestamp: number;
}

export interface JobStatus {
  id: string;
  status: 'queued' | 'processing' | 'completed' | 'failed';
  createdAt: number;
  updatedAt: number;
  result?: unknown;
  error?: string;
}

const MODEL_CONSTANTS = {
  STABLE_VIDEO: {
    MAX_FRAMES: 25,
    FPS: 8,
    MODEL: 'stability-ai:stable-video-diffusion-img2vid-xt',
  },
  ANIMATE_DIFF: {
    FRAMES_PER_SECOND: 16,
    FPS: 16,
    PREVIEW_FRAMES: 16,
    PREVIEW_FPS: 8,
    MODEL: 'lucataco:animate-diff',
    GUIDANCE_SCALE: 7.5,
  },
  ZEROSCOPE: {
    FRAMES_PER_SECOND: 24,
    FPS: 24,
    WIDTH: 1024,
    HEIGHT: 576,
    MODEL: 'anotherjesse:zeroscope-v2-xl',
  },
  MODELSCOPE: {
    FRAMES_PER_SECOND: 8,
    MAX_FRAMES: 16,
    INFERENCE_STEPS: 25,
    MODEL: 'cjwbw:modelscope',
  },
} as const;

const VALID_MODELS = ['stable-video', 'animate-diff', 'zeroscope', 'modelscope'] as const;
const VALID_STYLES = ['realistic', 'anime', '3d', 'cinematic', 'artistic'] as const;
const VALID_QUALITIES = ['standard', 'high', 'ultra'] as const;

const STYLE_ENHANCEMENTS: Record<string, string> = {
  realistic: 'photorealistic, 8k, highly detailed, cinematic lighting',
  anime: 'anime style, studio ghibli inspired, vibrant colors',
  '3d': '3d render, pixar style, volumetric lighting',
  cinematic: 'cinematic, dramatic lighting, film grain, anamorphic lens',
  artistic: 'artistic, oil painting style, impressionist',
} as const;

const RESOLUTIONS: Record<string, string> = {
  standard: '512x512',
  high: '1024x576',
  ultra: '1920x1080',
} as const;

const FPS_VALUES: Record<string, number> = {
  standard: 15,
  high: 24,
  ultra: 30,
} as const;

const MODEL_MULTIPLIERS: Record<string, number> = {
  'stable-video': 1.5,
  'animate-diff': 1.2,
  'zeroscope': 1.8,
  'modelscope': 0.8,
} as const;

const BASE_TIME_PER_SECOND = 15000;
const MAX_RETRIES = 3;
const RETRY_DELAY = 1000;

let replicateClient: Replicate | null = null;
const jobs = new Map<string, JobStatus>();

export function initializeOrchestrator(): void {
  const token = process.env.REPLICATE_API_TOKEN;
  if (!token) {
    throw new Error('REPLICATE_API_TOKEN environment variable is required');
  }
  replicateClient = new Replicate({ auth: token });
}

export function selectBestModels(duration: number): string[] {
  if (duration <= 4) {
    return ['stable-video'];
  }
  if (duration <= 7) {
    return ['modelscope', 'animate-diff'];
  }
  return ['zeroscope', 'animate-diff'];
}

export function estimateProcessingTime(models: string[], duration: number): number {
  let total = 0;

  for (const model of models) {
    const multiplier = MODEL_MULTIPLIERS[model] || 1;
    total += BASE_TIME_PER_SECOND * duration * multiplier;
  }

  return Math.round(total / models.length);
}

export async function chainModels(config: ChainConfig): Promise<ChainResult> {
  if (!replicateClient) {
    throw new Error('Orchestrator not initialized. Call initializeOrchestrator() first.');
  }

  validateChainConfig(config);

  const steps: ChainStep[] = [];
  let currentPrompt = config.prompt;
  let finalVideoUrl = '';

  const modelChain = buildModelChain(config.models, config.quality);

  for (const step of modelChain) {
    const startTime = Date.now();

    const output = await executeModelWithRetry(step, {
      prompt: currentPrompt,
      duration: config.duration,
      style: config.style,
    });

    steps.push({
      model: step.model,
      output,
      duration: Date.now() - startTime,
      timestamp: Date.now(),
    });

    if (step.final) {
      finalVideoUrl = output;
    } else {
      currentPrompt = output;
    }
  }

  const resolution = RESOLUTIONS[config.quality] || RESOLUTIONS.high;
  const fps = FPS_VALUES[config.quality] || FPS_VALUES.high;

  return {
    videoUrl: finalVideoUrl,
    intermediateSteps: steps,
    metadata: {
      modelsUsed: config.models,
      totalDuration: config.duration,
      resolution,
      fps,
    },
  };
}

function validateChainConfig(config: ChainConfig): void {
  if (!config.prompt || typeof config.prompt !== 'string') {
    throw new Error('Invalid prompt: must be a non-empty string');
  }

  if (config.prompt.length > 1000) {
    throw new Error('Prompt too long: maximum 1000 characters');
  }

  if (config.duration < 1 || config.duration > 60) {
    throw new Error('Invalid duration: must be between 1 and 60 seconds');
  }

  if (!Array.isArray(config.models) || config.models.length === 0) {
    throw new Error('Invalid models: must be a non-empty array');
  }

  for (const model of config.models) {
    if (!VALID_MODELS.includes(model as any)) {
      throw new Error(`Invalid model: ${model}. Must be one of: ${VALID_MODELS.join(', ')}`);
    }
  }

  if (!VALID_STYLES.includes(config.style as any)) {
    throw new Error(`Invalid style: ${config.style}. Must be one of: ${VALID_STYLES.join(', ')}`);
  }

  if (!VALID_QUALITIES.includes(config.quality as any)) {
    throw new Error(`Invalid quality: ${config.quality}. Must be one of: ${VALID_QUALITIES.join(', ')}`);
  }
}

function buildModelChain(
  models: string[],
  quality: string
): Array<{ model: string; final: boolean }> {
  return models.map((model, index) => ({
    model,
    final: index === models.length - 1,
  }));
}

async function executeModelWithRetry(
  step: { model: string; final: boolean },
  params: { prompt: string; duration: number; style: string }
): Promise<string> {
  let lastError: Error | undefined;

  for (let attempt = 0; attempt < MAX_RETRIES; attempt++) {
    try {
      return await executeModel(step, params);
    } catch (error) {
      lastError = error instanceof Error ? error : new Error(String(error));

      if (attempt < MAX_RETRIES - 1) {
        const isRateLimit = lastError.message.toLowerCase().includes('rate limit');
        const isTimeout = lastError.message.toLowerCase().includes('timeout');

        if (isRateLimit || isTimeout) {
          const delay = RETRY_DELAY * (attempt + 1);
          console.log(`Model ${step.model} attempt ${attempt + 1} failed, retrying in ${delay}ms...`);
          await new Promise(resolve => setTimeout(resolve, delay));
          continue;
        }
      }
    }
  }

  throw lastError || new Error(`Model ${step.model} failed after ${MAX_RETRIES} attempts`);
}

async function executeModel(
  step: { model: string; final: boolean },
  params: { prompt: string; duration: number; style: string }
): Promise<string> {
  if (!replicateClient) {
    throw new Error('Orchestrator not initialized');
  }

  const { model, final } = step;

  switch (model) {
    case 'stable-video':
      return await runStableVideoDiffusion(params);
    case 'animate-diff':
      return final
        ? await runAnimateDiff(params)
        : await runAnimateDiffPreview(params);
    case 'zeroscope':
      return await runZeroScope(params);
    case 'modelscope':
      return await runModelScope(params);
    default:
      throw new Error(`Unknown model: ${model}`);
  }
}

async function runStableVideoDiffusion(params: {
  prompt: string;
  duration: number;
  style: string;
}): Promise<string> {
  if (!replicateClient) throw new Error('Orchestrator not initialized');

  const output = await replicateClient.run(
    MODEL_CONSTANTS.STABLE_VIDEO.MODEL,
    {
      input: {
        input_image: params.prompt,
        frames: Math.min(params.duration * MODEL_CONSTANTS.STABLE_VIDEO.FPS, MODEL_CONSTANTS.STABLE_VIDEO.MAX_FRAMES),
        fps: MODEL_CONSTANTS.STABLE_VIDEO.FPS,
      },
    }
  );

  return extractVideoUrl(output);
}

async function runAnimateDiff(params: {
  prompt: string;
  duration: number;
  style: string;
}): Promise<string> {
  if (!replicateClient) throw new Error('Orchestrator not initialized');

  const stylePrompt = enhancePromptWithStyle(params.prompt, params.style);

  const output = await replicateClient.run(MODEL_CONSTANTS.ANIMATE_DIFF.MODEL, {
    input: {
      prompt: stylePrompt,
      n_prompt: 'bad quality, worse quality, low resolution',
      num_frames: params.duration * MODEL_CONSTANTS.ANIMATE_DIFF.FRAMES_PER_SECOND,
      guidance_scale: MODEL_CONSTANTS.ANIMATE_DIFF.GUIDANCE_SCALE,
      fps: MODEL_CONSTANTS.ANIMATE_DIFF.FPS,
    },
  });

  return extractVideoUrl(output);
}

async function runAnimateDiffPreview(params: {
  prompt: string;
  duration: number;
  style: string;
}): Promise<string> {
  if (!replicateClient) throw new Error('Orchestrator not initialized');

  const output = await replicateClient.run(MODEL_CONSTANTS.ANIMATE_DIFF.MODEL, {
    input: {
      prompt: params.prompt,
      num_frames: MODEL_CONSTANTS.ANIMATE_DIFF.PREVIEW_FRAMES,
      fps: MODEL_CONSTANTS.ANIMATE_DIFF.PREVIEW_FPS,
    },
  });

  return extractVideoUrl(output);
}

async function runZeroScope(params: {
  prompt: string;
  duration: number;
  style: string;
}): Promise<string> {
  if (!replicateClient) throw new Error('Orchestrator not initialized');

  const stylePrompt = enhancePromptWithStyle(params.prompt, params.style);

  const output = await replicateClient.run(MODEL_CONSTANTS.ZEROSCOPE.MODEL, {
    input: {
      prompt: stylePrompt,
      num_frames: params.duration * MODEL_CONSTANTS.ZEROSCOPE.FRAMES_PER_SECOND,
      fps: MODEL_CONSTANTS.ZEROSCOPE.FPS,
      width: MODEL_CONSTANTS.ZEROSCOPE.WIDTH,
      height: MODEL_CONSTANTS.ZEROSCOPE.HEIGHT,
    },
  });

  return extractVideoUrl(output);
}

async function runModelScope(params: {
  prompt: string;
  duration: number;
  style: string;
}): Promise<string> {
  if (!replicateClient) throw new Error('Orchestrator not initialized');

  const stylePrompt = enhancePromptWithStyle(params.prompt, params.style);

  const output = await replicateClient.run(MODEL_CONSTANTS.MODELSCOPE.MODEL, {
    input: {
      prompt: stylePrompt,
      num_inference_steps: MODEL_CONSTANTS.MODELSCOPE.INFERENCE_STEPS,
      num_frames: Math.min(
        params.duration * MODEL_CONSTANTS.MODELSCOPE.FRAMES_PER_SECOND,
        MODEL_CONSTANTS.MODELSCOPE.MAX_FRAMES
      ),
    },
  });

  return extractVideoUrl(output);
}

function enhancePromptWithStyle(prompt: string, style: string): string {
  const enhancement = STYLE_ENHANCEMENTS[style] || STYLE_ENHANCEMENTS.cinematic;
  return `${prompt}, ${enhancement}`;
}

function extractVideoUrl(output: unknown): string {
  if (typeof output === 'string' && output.length > 0) {
    if (isValidUrl(output)) {
      return output;
    }
    throw new Error(`Invalid video URL: ${output}`);
  }

  if (Array.isArray(output) && output.length > 0) {
    const first = output[0];
    if (typeof first === 'string' && isValidUrl(first)) {
      return first;
    }
    throw new Error(`Invalid video URL in array: ${String(first)}`);
  }

  if (isObject(output)) {
    if (typeof output.url === 'string' && isValidUrl(output.url)) {
      return output.url;
    }
    throw new Error(`Object missing valid url property: ${JSON.stringify(output)}`);
  }

  throw new Error(`Could not extract video URL from model output: ${JSON.stringify(output)}`);
}

function isValidUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

function isObject(val: unknown): val is Record<string, unknown> {
  return typeof val === 'object' && val !== null && !Array.isArray(val);
}

export function setJobStatus(jobId: string, status: JobStatus['status'], data?: unknown): void {
  const now = Date.now();
  const existing = jobs.get(jobId);

  const jobStatus: JobStatus = {
    id: jobId,
    status,
    createdAt: existing?.createdAt || now,
    updatedAt: now,
    result: data,
    error: data && typeof data === 'object' && 'error' in data
      ? String(data.error)
      : undefined,
  };

  jobs.set(jobId, jobStatus);
}

export function getJobStatus(jobId: string): JobStatus | undefined {
  return jobs.get(jobId);
}

export function getAllJobs(): JobStatus[] {
  return Array.from(jobs.values()).sort(
    (a, b) => b.createdAt - a.createdAt
  );
}

export function deleteJob(jobId: string): boolean {
  return jobs.delete(jobId);
}

export function clearOldJobs(maxAge: number = 86400000): number {
  const now = Date.now();
  let deleted = 0;

  for (const [jobId, job] of jobs.entries()) {
    if (now - job.createdAt > maxAge) {
      jobs.delete(jobId);
      deleted++;
    }
  }

  return deleted;
}
