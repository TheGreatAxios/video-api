export interface PriceRequest {
  prompt: string;
  duration: number;
  models?: string[];
  style?: string;
  quality?: string;
}

export interface PriceBreakdown {
  basePrice: number;
  durationMultiplier: number;
  modelMultiplier: number;
  qualityMultiplier: number;
  styleMultiplier: number;
  demandMultiplier: number;
  complexityMultiplier: number;
}

export interface PriceEstimate {
  total: number;
  breakdown: PriceBreakdown;
}

export interface DemandMetrics {
  currentLoad: number;
  requestVelocity: number;
  averageProcessingTime: number;
  queueDepth: number;
}

const MODEL_COSTS: Record<string, number> = {
  'stable-video': 1.5,
  'animate-diff': 1.2,
  'zeroscope': 1.8,
  'modelscope': 0.8,
} as const;

const QUALITY_COSTS: Record<string, number> = {
  standard: 1.0,
  high: 1.5,
  ultra: 2.5,
} as const;

const STYLE_COSTS: Record<string, number> = {
  realistic: 1.3,
  anime: 1.1,
  '3d': 1.4,
  cinematic: 1.2,
  artistic: 1.1,
} as const;

const VALID_STYLES = Object.keys(STYLE_COSTS);
const VALID_QUALITIES = Object.keys(QUALITY_COSTS);
const VALID_MODELS = Object.keys(MODEL_COSTS);

const BASE_PRICE_PER_SECOND = 0.05;
const HISTORY_WINDOW = 100;
const DEMAND_UPDATE_INTERVAL = 60000;
const MAX_SURGE_MULTIPLIER = 3.0;
const MIN_PROCESSING_TIME = 1000;

const ADJECTIVE_PATTERN = /\b(beautiful|stunning|detailed|intricate|complex)\b/i;
const TECHNICAL_PATTERN = /\b(4k|8k|hdr|ray-tracing|volumetric|cinematic)\b/i;

let demandMetrics: DemandMetrics = {
  currentLoad: 0.5,
  requestVelocity: 1.0,
  averageProcessingTime: 30000,
  queueDepth: 0,
};

let priceHistory: Array<{ timestamp: number; price: number }> = [];
let lastDemandUpdate = 0;
let historyLock = false;

export function initializePricing(): void {
  demandMetrics = {
    currentLoad: 0.5,
    requestVelocity: 1.0,
    averageProcessingTime: 30000,
    queueDepth: 0,
  };
  priceHistory = [];
  lastDemandUpdate = 0;
  historyLock = false;
}

export async function calculatePrice(request: PriceRequest): Promise<PriceEstimate> {
  validatePriceRequest(request);
  await updateDemandMetricsIfNeeded();

  const breakdown: PriceBreakdown = {
    basePrice: calculateBasePrice(request),
    durationMultiplier: calculateDurationMultiplier(request.duration),
    modelMultiplier: calculateModelMultiplier(request.models),
    qualityMultiplier: calculateQualityMultiplier(request.quality),
    styleMultiplier: calculateStyleMultiplier(request.style),
    demandMultiplier: calculateDemandMultiplier(),
    complexityMultiplier: calculateComplexityMultiplier(request.prompt),
  };

  const total = applyMultipliers(breakdown.basePrice, breakdown);
  recordPrice(total);

  return { total, breakdown };
}

export async function adjustForProcessingTime(
  originalPrice: number,
  processingTime: number
): Promise<number> {
  const expectedTime = Math.max(demandMetrics.averageProcessingTime, MIN_PROCESSING_TIME);
  const ratio = processingTime / expectedTime;

  let adjustment = 1.0;

  if (ratio > 2.0) {
    adjustment = 1.2;
  } else if (ratio > 1.5) {
    adjustment = 1.1;
  } else if (ratio < 0.3) {
    adjustment = 0.8;
  } else if (ratio < 0.5) {
    adjustment = 0.9;
  }

  const adjustedPrice = originalPrice * adjustment;
  return Math.round((adjustedPrice + Number.EPSILON) * 100) / 100;
}

function validatePriceRequest(request: PriceRequest): void {
  if (!request.prompt || typeof request.prompt !== 'string') {
    throw new Error('Invalid prompt: must be a non-empty string');
  }

  if (request.duration < 1 || request.duration > 60) {
    throw new Error('Invalid duration: must be between 1 and 60 seconds');
  }

  if (request.models) {
    if (!Array.isArray(request.models) || request.models.length === 0) {
      throw new Error('Invalid models: must be a non-empty array');
    }

    for (const model of request.models) {
      if (!VALID_MODELS.includes(model)) {
        throw new Error(`Invalid model: ${model}. Must be one of: ${VALID_MODELS.join(', ')}`);
      }
    }
  }

  if (request.style && !VALID_STYLES.includes(request.style)) {
    throw new Error(`Invalid style: ${request.style}. Must be one of: ${VALID_STYLES.join(', ')}`);
  }

  if (request.quality && !VALID_QUALITIES.includes(request.quality)) {
    throw new Error(`Invalid quality: ${request.quality}. Must be one of: ${VALID_QUALITIES.join(', ')}`);
  }
}

function calculateBasePrice(request: PriceRequest): number {
  return BASE_PRICE_PER_SECOND * request.duration;
}

function calculateDurationMultiplier(duration: number): number {
  if (duration <= 4) return 1.0;
  if (duration <= 7) return 1.2;
  return 1.5;
}

function calculateModelMultiplier(models?: string[]): number {
  if (!models || models.length === 0) return 1.0;

  const totalCost = models.reduce((sum, model) => {
    return sum + (MODEL_COSTS[model] || 1.0);
  }, 0);

  const avgCost = totalCost / models.length;
  return avgCost * (1 + (models.length - 1) * 0.1);
}

function calculateQualityMultiplier(quality?: string): number {
  return QUALITY_COSTS[quality || 'high'] || QUALITY_COSTS.high;
}

function calculateStyleMultiplier(style?: string): number {
  return STYLE_COSTS[style || 'cinematic'] || STYLE_COSTS.cinematic;
}

function calculateDemandMultiplier(): number {
  const { currentLoad, requestVelocity, queueDepth } = demandMetrics;

  let multiplier = 1.0;

  multiplier *= 1 + currentLoad * 0.5;
  multiplier *= 1 + (requestVelocity - 1) * 0.3;
  multiplier *= 1 + queueDepth * 0.1;

  return Math.min(multiplier, MAX_SURGE_MULTIPLIER);
}

function calculateComplexityMultiplier(prompt: string): number {
  const wordCount = prompt.split(/\s+/).length;
  const hasAdjectives = ADJECTIVE_PATTERN.test(prompt);
  const hasTechnical = TECHNICAL_PATTERN.test(prompt);

  let multiplier = 1.0;

  if (wordCount > 50) multiplier *= 1.2;
  else if (wordCount > 30) multiplier *= 1.1;

  if (hasAdjectives) multiplier *= 1.05;
  if (hasTechnical) multiplier *= 1.15;

  return Math.min(multiplier, 1.5);
}

function applyMultipliers(
  basePrice: number,
  breakdown: Omit<PriceBreakdown, 'basePrice'>
): number {
  let price = basePrice;

  price = Math.max(0, price);
  price *= breakdown.durationMultiplier;
  price *= breakdown.modelMultiplier;
  price *= breakdown.qualityMultiplier;
  price *= breakdown.styleMultiplier;
  price *= breakdown.demandMultiplier;
  price *= breakdown.complexityMultiplier;

  price = Math.max(price, BASE_PRICE_PER_SECOND);

  return Math.round((price + Number.EPSILON) * 100) / 100;
}

function recordPrice(price: number): void {
  if (historyLock) {
    return;
  }

  try {
    historyLock = true;

    priceHistory.push({
      timestamp: Date.now(),
      price: Math.max(0, price),
    });

    while (priceHistory.length > HISTORY_WINDOW) {
      priceHistory.shift();
    }
  } finally {
    historyLock = false;
  }
}

async function updateDemandMetricsIfNeeded(): Promise<void> {
  const now = Date.now();

  if (now - lastDemandUpdate < DEMAND_UPDATE_INTERVAL) {
    return;
  }

  lastDemandUpdate = now;

  const recentPrices = priceHistory.slice(-20);

  if (recentPrices.length === 0) {
    return;
  }

  const avgRecentPrice =
    recentPrices.reduce((sum, p) => sum + p.price, 0) / recentPrices.length;

  const volatility = calculateVolatility(recentPrices);

  demandMetrics = {
    ...demandMetrics,
    currentLoad: Math.min(0.3 + volatility * 2, 1.0),
    requestVelocity: 1 + (Math.random() - 0.5) * 0.2,
  };
}

function calculateVolatility(prices: Array<{ timestamp: number; price: number }>): number {
  if (prices.length < 2) {
    return 0;
  }

  const mean = prices.reduce((sum, p) => sum + p.price, 0) / prices.length;

  if (mean === 0) {
    return 0;
  }

  const variance =
    prices.reduce((sum, p) => sum + Math.pow(p.price - mean, 2), 0) / prices.length;

  return Math.sqrt(variance) / mean;
}

export function getDemandMetrics(): DemandMetrics {
  return { ...demandMetrics };
}

export function setDemandMetrics(metrics: Partial<DemandMetrics>): void {
  demandMetrics = { ...demandMetrics, ...metrics };
}

export function incrementQueueDepth(): void {
  demandMetrics.queueDepth++;
}

export function decrementQueueDepth(): void {
  demandMetrics.queueDepth = Math.max(0, demandMetrics.queueDepth - 1);
}

export function getPriceHistory(): Array<{ timestamp: number; price: number }> {
  return [...priceHistory];
}

export function clearPriceHistory(): void {
  priceHistory = [];
}
