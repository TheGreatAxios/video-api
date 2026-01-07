import { describe, test, expect, beforeAll } from 'bun:test';
import * as orchestrator from './src/orchestrator.js';
import * as pricing from './src/pricing.js';

describe('FaremeterPricing', () => {
  test('should calculate base price correctly', async () => {
    const result = await pricing.calculatePrice({
      prompt: 'A simple video',
      duration: 5,
    });

    expect(result.total).toBeGreaterThan(0);
    expect(result.breakdown.basePrice).toBeGreaterThan(0);
  });

  test('should apply duration multiplier', async () => {
    const shortVideo = await pricing.calculatePrice({
      prompt: 'Test video',
      duration: 3,
    });

    const longVideo = await pricing.calculatePrice({
      prompt: 'Test video',
      duration: 10,
    });

    expect(longVideo.total).toBeGreaterThan(shortVideo.total);
  });

  test('should apply quality multiplier', async () => {
    const standardQuality = await pricing.calculatePrice({
      prompt: 'Test video',
      duration: 5,
      quality: 'standard',
    });

    const ultraQuality = await pricing.calculatePrice({
      prompt: 'Test video',
      duration: 5,
      quality: 'ultra',
    });

    expect(ultraQuality.total).toBeGreaterThan(standardQuality.total);
  });

  test('should adjust price based on processing time', async () => {
    const basePrice = 1.0;
    const fastProcessing = await pricing.adjustForProcessingTime(basePrice, 5000);
    const slowProcessing = await pricing.adjustForProcessingTime(basePrice, 60000);

    expect(slowProcessing).toBeGreaterThan(fastProcessing);
  });
});

describe('VideoChainOrchestrator', () => {
  beforeAll(() => {
    if (process.env.REPLICATE_API_TOKEN) {
      orchestrator.initializeOrchestrator();
    }
  });

  test('should select appropriate models for short duration', () => {
    if (!process.env.REPLICATE_API_TOKEN) {
      console.log('Skipping: REPLICATE_API_TOKEN not set');
      return;
    }
    const models = orchestrator.selectBestModels(3);
    expect(models).toContain('stable-video');
  });

  test('should select appropriate models for long duration', () => {
    if (!process.env.REPLICATE_API_TOKEN) {
      console.log('Skipping: REPLICATE_API_TOKEN not set');
      return;
    }
    const models = orchestrator.selectBestModels(10);
    expect(models.length).toBeGreaterThanOrEqual(2);
  });

  test('should estimate processing time', () => {
    if (!process.env.REPLICATE_API_TOKEN) {
      console.log('Skipping: REPLICATE_API_TOKEN not set');
      return;
    }
    const time = orchestrator.estimateProcessingTime(['stable-video'], 4);
    expect(time).toBeGreaterThan(0);
  });

  test('should manage job status', () => {
    if (!process.env.REPLICATE_API_TOKEN) {
      console.log('Skipping: REPLICATE_API_TOKEN not set');
      return;
    }
    const jobId = 'test-job-123';
    orchestrator.setJobStatus(jobId, 'processing', { test: 'data' });

    const status = orchestrator.getJobStatus(jobId);
    expect(status).toBeDefined();
    expect(status?.status).toBe('processing');
  });

  test('should return all jobs', () => {
    if (!process.env.REPLICATE_API_TOKEN) {
      console.log('Skipping: REPLICATE_API_TOKEN not set');
      return;
    }
    const jobs = orchestrator.getAllJobs();
    expect(Array.isArray(jobs)).toBe(true);
    expect(jobs.length).toBeGreaterThan(0);
  });
});

describe('API Integration', () => {
  let baseUrl: string;
  let serverRunning: boolean = false;

  beforeAll(async () => {
    baseUrl = process.env.API_URL || 'http://localhost:3000';
    try {
      const response = await fetch(`${baseUrl}/health`, {
        method: 'GET',
        signal: AbortSignal.timeout(1000),
      });
      const data = await response.json();
      serverRunning = response.ok && data.status === 'healthy';
    } catch {
      serverRunning = false;
    }
  });

  test('should return health check', async () => {
    if (!serverRunning) {
      console.log('Skipping: Server not running');
      return;
    }
    const response = await fetch(`${baseUrl}/health`);
    expect(response.status).toBe(200);

    const data = await response.json();
    expect(data.status).toBe('healthy');
  });

  test('should return available models', async () => {
    if (!serverRunning) {
      console.log('Skipping: Server not running');
      return;
    }
    const response = await fetch(`${baseUrl}/api/models`);
    expect(response.status).toBe(200);

    const data = await response.json();
    expect(data.models).toBeInstanceOf(Array);
    expect(data.models.length).toBeGreaterThan(0);
  });

  test('should estimate price', async () => {
    if (!serverRunning) {
      console.log('Skipping: Server not running');
      return;
    }
    const response = await fetch(`${baseUrl}/api/price`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        prompt: 'A beautiful landscape video',
        duration: 5,
        quality: 'high',
      }),
    });

    expect(response.status).toBe(200);

    const data = await response.json();
    expect(data.estimatedPrice).toBeGreaterThan(0);
  });

  test('should reject invalid prompts', async () => {
    if (!serverRunning) {
      console.log('Skipping: Server not running');
      return;
    }
    const response = await fetch(`${baseUrl}/api/generate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        prompt: 'bad',
        duration: 5,
      }),
    });

    expect(response.status).toBe(400);
  });
});
