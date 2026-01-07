import { Hono } from 'hono';
import { cors } from 'hono/cors';
import { zValidator } from '@hono/zod-validator';
import { z } from 'zod';
import * as orchestrator from './orchestrator.js';
import * as guardrail from './guardrails.js';
import * as pricing from './pricing.js';
import * as skale from './skale.js';

interface EnvConfig {
  REPLICATE_API_TOKEN: string;
  OPENAI_API_KEY: string;
  SKALE_RPC_URL: string;
  PRIVATE_KEY: string;
  ALLOWED_ORIGINS?: string;
  LOG_LEVEL?: string;
}

const MAX_REQUEST_SIZE = 10 * 1024 * 1024;
const MAX_JOBS_PER_PAGE = 100;
const DEFAULT_JOBS_PER_PAGE = 50;
const VIDEO_GENERATION_TIMEOUT = 300000;

function validateEnv(): EnvConfig {
  const required: (keyof EnvConfig)[] = [
    'REPLICATE_API_TOKEN',
    'OPENAI_API_KEY',
    'SKALE_RPC_URL',
    'PRIVATE_KEY',
  ];

  const missing = required.filter(key => !process.env[key]);
  if (missing.length > 0) {
    throw new Error(`Missing required environment variables: ${missing.join(', ')}`);
  }

  const config: EnvConfig = {
    REPLICATE_API_TOKEN: process.env.REPLICATE_API_TOKEN!,
    OPENAI_API_KEY: process.env.OPENAI_API_KEY!,
    SKALE_RPC_URL: process.env.SKALE_RPC_URL!,
    PRIVATE_KEY: process.env.PRIVATE_KEY!,
    ALLOWED_ORIGINS: process.env.ALLOWED_ORIGINS,
    LOG_LEVEL: process.env.LOG_LEVEL || 'info',
  };

  if (!config.SKALE_RPC_URL.startsWith('http')) {
    throw new Error('SKALE_RPC_URL must be a valid URL starting with http:// or https://');
  }

  if (!config.PRIVATE_KEY.startsWith('0x')) {
    throw new Error('PRIVATE_KEY must be a valid hex string starting with 0x');
  }

  if (config.PRIVATE_KEY.length !== 66) {
    throw new Error('PRIVATE_KEY must be 32 bytes (66 hex characters with 0x prefix)');
  }

  return config;
}

let envConfig: EnvConfig;

try {
  envConfig = validateEnv();
} catch (error) {
  console.error('Environment validation failed:', error);
  throw error;
}

orchestrator.initializeOrchestrator();
guardrail.initializeGuardrail();
pricing.initializePricing();
skale.initializeSkale();

const app = new Hono();

const allowedOrigins = envConfig.ALLOWED_ORIGINS?.split(',') || ['http://localhost:3000'];

app.use('*', cors({
  origin: (origin) => {
    if (!origin) return allowedOrigins[0];
    return allowedOrigins.includes(origin) ? origin : allowedOrigins[0];
  },
  credentials: true,
  maxAge: 600,
}));

app.use('*', async (c, next) => {
  const requestId = crypto.randomUUID();
  c.set('requestId', requestId);

  const contentLength = c.req.header('content-length');
  if (contentLength) {
    const size = parseInt(contentLength, 10);
    if (size > MAX_REQUEST_SIZE) {
      return c.json({ error: 'Request too large', requestId }, 413);
    }
  }

  const startTime = Date.now();
  await next();
  const duration = Date.now() - startTime;

  c.header('X-Request-ID', requestId);
  c.header('X-Response-Time', `${duration}ms`);

  console.log(`[${requestId}] ${c.req.method} ${c.req.url} - ${c.res.status} (${duration}ms)`);
});

const activeJobs = new Map<string, Set<string>>();

async function processVideoGenerationJob(
  jobId: string,
  requestId: string,
  sanitizedPrompt: string,
  duration: number,
  models: string[],
  style: string,
  quality: string,
  initialPrice: number,
  walletAddress: string | undefined,
  userJobs: Set<string>,
  startTime: number
): Promise<void> {
  try {
    orchestrator.setJobStatus(jobId, 'processing', {
      startTime,
      prompt: sanitizedPrompt,
      models,
      estimatedPrice: initialPrice,
    });

    const timeoutPromise = new Promise<never>((_, reject) => {
      setTimeout(() => reject(new Error('Video generation timeout')), VIDEO_GENERATION_TIMEOUT);
    });

    const chainResult = await Promise.race([
      orchestrator.chainModels({
        prompt: sanitizedPrompt,
        duration,
        models,
        style,
        quality,
      }),
      timeoutPromise,
    ]) as orchestrator.ChainResult;

    const processingTime = Date.now() - startTime;
    const dynamicPrice = await pricing.adjustForProcessingTime(initialPrice, processingTime);

    if (walletAddress) {
      const paymentResult = await skale.processPayment({
        walletAddress,
        amount: dynamicPrice,
        jobId,
      });

      orchestrator.setJobStatus(jobId, 'completed', {
        ...chainResult,
        processingTime,
        finalPrice: dynamicPrice,
        payment: paymentResult,
      });
    } else {
      orchestrator.setJobStatus(jobId, 'completed', {
        ...chainResult,
        processingTime,
        finalPrice: dynamicPrice,
      });
    }
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : 'Unknown error';
    console.error(`[${requestId}] Job ${jobId} failed:`, error);

    orchestrator.setJobStatus(jobId, 'failed', {
      error: errorMessage,
      timestamp: Date.now(),
    });
  } finally {
    userJobs.delete(jobId);
  }
}

const walletAddressSchema = z.string().optional().refine(
  (val) => {
    if (!val) return true;
    return /^0x[a-fA-F0-9]{40}$/.test(val);
  },
  { message: 'Invalid Ethereum address format. Must be 0x followed by 40 hex characters' }
);

const videoGenerationSchema = z.object({
  prompt: z.string().trim().min(10).max(500),
  duration: z.number().int().min(3).max(10).optional(),
  models: z.array(z.enum(['stable-video', 'animate-diff', 'zeroscope', 'modelscope'])).min(1).max(4).optional(),
  style: z.enum(['realistic', 'anime', '3d', 'cinematic', 'artistic']).optional(),
  quality: z.enum(['standard', 'high', 'ultra']).optional(),
  walletAddress: walletAddressSchema,
});

app.get('/', (c) => {
  return c.json({
    name: 'X402 Video Generation API',
    version: '1.0.0',
    endpoints: {
      health: '/health',
      generate: '/api/generate',
      price: '/api/price',
      models: '/api/models',
      status: '/api/status/:jobId',
      jobs: '/api/jobs',
    }
  });
});

app.get('/health', async (c) => {
  const checks: Record<string, boolean> = {
    api: true,
    replicate: false,
    openai: false,
    skale: false,
  };

  try {
    const replicateCheck = await fetch('https://api.replicate.com/v1/predictions', {
      method: 'POST',
      headers: {
        'Authorization': `Token ${envConfig.REPLICATE_API_TOKEN}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ version: 'test' }),
      signal: AbortSignal.timeout(5000),
    }).catch(() => null);
    checks.replicate = replicateCheck !== null;

    const openaiCheck = await fetch('https://api.openai.com/v1/models', {
      headers: {
        'Authorization': `Bearer ${envConfig.OPENAI_API_KEY}`,
      },
      signal: AbortSignal.timeout(5000),
    }).catch(() => null);
    checks.openai = openaiCheck !== null;

    const skaleCheck = await fetch(envConfig.SKALE_RPC_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', method: 'eth_blockNumber', params: [], id: 1 }),
      signal: AbortSignal.timeout(5000),
    }).catch(() => null);
    checks.skale = skaleCheck !== null;
  } catch (error) {
    console.error('Health check error:', error);
  }

  const healthy = Object.values(checks).every(v => v);
  const statusCode = healthy ? 200 : 503;

  return c.json({
    status: healthy ? 'healthy' : 'degraded',
    timestamp: Date.now(),
    checks,
    uptime: process.uptime(),
  }, statusCode);
});

app.get('/api/models', (c) => {
  return c.json({
    models: [
      {
        id: 'stable-video',
        name: 'Stable Video Diffusion',
        description: 'High-quality video generation from images',
        capabilities: ['img2vid'],
        maxDuration: 4,
        recommendedFor: ['short clips', 'high quality', 'image-to-video'],
      },
      {
        id: 'animate-diff',
        name: 'AnimateDiff',
        description: 'Text-to-video with animation capabilities',
        capabilities: ['txt2vid'],
        maxDuration: 8,
        recommendedFor: ['animation', 'medium length', 'stylized content'],
      },
      {
        id: 'zeroscope',
        name: 'ZeroScope V2',
        description: 'Watermark-free text-to-video',
        capabilities: ['txt2vid'],
        maxDuration: 10,
        recommendedFor: ['longer videos', 'watermark-free', 'cinematic'],
      },
      {
        id: 'modelscope',
        name: 'ModelScope',
        description: 'Fast text-to-video generation',
        capabilities: ['txt2vid'],
        maxDuration: 6,
        recommendedFor: ['quick generation', 'prototyping', 'preview'],
      }
    ]
  });
});

app.post('/api/price', zValidator('json', videoGenerationSchema.omit({ walletAddress: true })), async (c) => {
  const data = c.req.valid('json');
  const requestId = c.get('requestId');

  try {
    const estimatedPrice = await pricing.calculatePrice(data);

    return c.json({
      estimatedPrice: estimatedPrice.total,
      breakdown: estimatedPrice.breakdown,
      currency: 'USD',
      validFor: 300,
      requestId,
    });
  } catch (error) {
    console.error(`[${requestId}] Price calculation error:`, error);
    return c.json({
      error: 'Price calculation failed',
      message: error instanceof Error ? error.message : 'Unknown error',
      requestId,
    }, 500);
  }
});

app.post('/api/generate', zValidator('json', videoGenerationSchema), async (c) => {
  const data = c.req.valid('json');
  const requestId = c.get('requestId');

  const clientIp = c.req.header('x-forwarded-for') || c.req.header('x-real-ip') || 'unknown';
  const jobKey = `${clientIp}`;

  if (!activeJobs.has(jobKey)) {
    activeJobs.set(jobKey, new Set());
  }

  const userJobs = activeJobs.get(jobKey)!;
  if (userJobs.size >= 5) {
    return c.json({
      error: 'Too many concurrent jobs',
      message: 'You have reached the maximum number of concurrent jobs. Please wait for some to complete.',
      requestId,
    }, 429);
  }

  const startTime = Date.now();

  try {
    const guardrailResult = await guardrail.validate(data.prompt);
    const priceEstimate = await pricing.calculatePrice(data);

    if (!guardrailResult.safe) {
      return c.json({
        error: 'Content validation failed',
        reasons: guardrailResult.reasons,
        suggestion: 'Please modify your prompt to comply with content policies.',
        severity: guardrailResult.severity,
        requestId,
      }, 400);
    }

    const jobId = crypto.randomUUID();
    userJobs.add(jobId);

    const sanitizedPrompt = guardrailResult.sanitizedPrompt || data.prompt;
    const models = data.models || orchestrator.selectBestModels(data.duration || 5);
    const initialPrice = priceEstimate.total;

    orchestrator.setJobStatus(jobId, 'queued', {
      startTime,
      prompt: sanitizedPrompt,
      models,
      estimatedPrice: initialPrice,
      requestId,
    });

    c.status(202);
    c.header('Content-Location', `/api/status/${jobId}`);

    processVideoGenerationJob(
      jobId,
      requestId,
      sanitizedPrompt,
      data.duration || 5,
      models,
      data.style || 'cinematic',
      data.quality || 'high',
      initialPrice,
      data.walletAddress,
      userJobs,
      startTime
    ).catch((error) => {
      console.error(`[${requestId}] Unhandled error in background job ${jobId}:`, error);
      userJobs.delete(jobId);
    });

    return c.json({
      jobId,
      status: 'queued',
      estimatedPrice: initialPrice,
      estimatedTime: orchestrator.estimateProcessingTime(models, data.duration || 5),
      checkStatus: `/api/status/${jobId}`,
      requestId,
    });

  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : 'Unknown error';
    console.error(`[${requestId}] Generation error:`, error);

    return c.json({
      error: 'Generation failed',
      message: errorMessage,
      requestId,
    }, 500);
  }
});

app.get('/api/status/:jobId', (c) => {
  const jobId = c.req.param('jobId');
  const status = orchestrator.getJobStatus(jobId);

  if (!status) {
    return c.json({
      error: 'Job not found',
      jobId,
    }, 404);
  }

  return c.json(status);
});

app.get('/api/jobs', (c) => {
  const page = Math.max(1, parseInt(c.req.query('page') || '1', 10));
  const limit = Math.min(
    MAX_JOBS_PER_PAGE,
    Math.max(1, parseInt(c.req.query('limit') || String(DEFAULT_JOBS_PER_PAGE), 10))
  );

  const allJobs = orchestrator.getAllJobs();
  const total = allJobs.length;
  const totalPages = Math.ceil(total / limit);
  const start = (page - 1) * limit;
  const end = start + limit;

  return c.json({
    jobs: allJobs.slice(start, end).map(job => ({
      id: job.id,
      status: job.status,
      createdAt: job.createdAt,
      hasResult: !!job.result,
    })),
    pagination: {
      page,
      limit,
      total,
      totalPages,
      hasNext: page < totalPages,
      hasPrev: page > 1,
    },
  });
});

app.onError((err, c) => {
  const requestId = c.get('requestId');
  console.error(`[${requestId}] Server error:`, err);

  return c.json({
    error: 'Internal server error',
    message: err.message,
    requestId,
  }, 500);
});

app.notFound((c) => {
  const requestId = c.get('requestId');
  return c.json({
    error: 'Not found',
    path: c.req.path,
    requestId,
  }, 404);
});

process.on('unhandledRejection', (reason, promise) => {
  console.error('Unhandled Rejection at:', promise, 'reason:', reason);
});

process.on('uncaughtException', (error) => {
  console.error('Uncaught Exception:', error);
  process.exit(1);
});

export default app;
