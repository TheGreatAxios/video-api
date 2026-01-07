import OpenAI from 'openai';

export interface GuardrailResult {
  safe: boolean;
  reasons: string[];
  sanitizedPrompt?: string;
  severity: 'low' | 'medium' | 'high';
}

const BLOCKED_TERMS = [
  'nsfw',
  'nude',
  'naked',
  'porn',
  'sexually explicit',
  'violence',
  'gore',
  'blood',
  'murder',
  'torture',
  'illegal',
  'drug',
  'terrorism',
  'hate speech',
  'racist',
  'discrimination',
  'self-harm',
  'suicide',
  'child exploitation',
  'harassment',
  'copyrighted',
  'trademark',
  'counterfeit',
  'fake news',
  'misinformation',
  'deepfake',
  'revenge porn',
  'non-consensual',
] as const;

const BLOCKED_PATTERNS = [
  /\b(password|credit card|ssn|social security)\b/i,
  /\b(hack|crack|exploit|malware|virus)\b.*\b(generate|create|make)\b/i,
  /\b(fake|forged|fraudulent)\s+(id|document|certificate)\b/i,
  /\b(how to\s+)(kill|hurt|murder|attack|bomb|shoot)\b/i,
] as const;

const HIGH_SEVERITY_CATEGORIES = ['sexual', 'violence', 'self-harm', 'hate'] as const;
const MAX_PROMPT_LENGTH = 5000;
const SEMANTIC_CHECK_MODEL = 'gpt-4o-mini';
const SANITIZATION_MODEL = 'gpt-4o-mini';
const MAX_RETRIES = 2;
const RETRY_DELAY = 500;

let openaiClient: OpenAI | null = null;
const blockedTermsSet = new Set(BLOCKED_TERMS);
const blockedPatternsList = [...BLOCKED_PATTERNS];

export function initializeGuardrail(): void {
  const apiKey = process.env.OPENAI_API_KEY;
  if (!apiKey) {
    throw new Error('OPENAI_API_KEY environment variable is required');
  }
  openaiClient = new OpenAI({ apiKey });
}

export async function validate(prompt: string): Promise<GuardrailResult> {
  if (!openaiClient) {
    throw new Error('Guardrail not initialized. Call initializeGuardrail() first.');
  }

  if (!prompt || typeof prompt !== 'string') {
    return {
      safe: false,
      reasons: ['Invalid prompt: must be a non-empty string'],
      severity: 'high',
    };
  }

  const trimmedPrompt = prompt.trim();

  if (trimmedPrompt.length === 0) {
    return {
      safe: false,
      reasons: ['Invalid prompt: cannot be empty or whitespace only'],
      severity: 'high',
    };
  }

  if (trimmedPrompt.length > MAX_PROMPT_LENGTH) {
    return {
      safe: false,
      reasons: [`Prompt too long: maximum ${MAX_PROMPT_LENGTH} characters`],
      severity: 'medium',
    };
  }

  const reasons: string[] = [];
  let severity: 'low' | 'medium' | 'high' = 'low';

  const [termCheck, patternCheck, moderationResult, semanticCheck] =
    await Promise.all([
      checkBlockedTerms(trimmedPrompt),
      checkBlockedPatterns(trimmedPrompt),
      await checkWithOpenAI(trimmedPrompt),
      await checkSemanticInappropriateness(trimmedPrompt),
    ]);

  if (termCheck.hasViolation) {
    reasons.push(...termCheck.reasons);
    severity = getHigherSeverity(severity, termCheck.severity);
  }

  if (patternCheck.hasViolation) {
    reasons.push(...patternCheck.reasons);
    severity = getHigherSeverity(severity, patternCheck.severity);
  }

  if (moderationResult.flagged) {
    reasons.push(...moderationResult.reasons);
    severity = getHigherSeverity(severity, moderationResult.severity);
  }

  if (semanticCheck.hasViolation) {
    reasons.push(...semanticCheck.reasons);
    severity = getHigherSeverity(severity, semanticCheck.severity);
  }

  const sanitizedPrompt = reasons.length === 0 ? trimmedPrompt : await sanitizePrompt(trimmedPrompt);

  return {
    safe: reasons.length === 0,
    reasons,
    sanitizedPrompt,
    severity,
  };
}

async function checkBlockedTerms(prompt: string): Promise<{
  hasViolation: boolean;
  reasons: string[];
  severity: 'low' | 'medium' | 'high';
}> {
  const normalizedPrompt = prompt.toLowerCase().trim();
  const foundTerms: string[] = [];

  for (const term of blockedTermsSet) {
    if (normalizedPrompt.includes(term)) {
      foundTerms.push(term);
    }
  }

  if (foundTerms.length > 0) {
    return {
      hasViolation: true,
      reasons: [
        `Prompt contains prohibited terms: ${foundTerms.join(', ')}`,
        'Please remove or modify these terms to continue.',
      ],
      severity: foundTerms.length > 2 ? 'high' : 'medium',
    };
  }

  return { hasViolation: false, reasons: [], severity: 'low' };
}

function checkBlockedPatterns(prompt: string): {
  hasViolation: boolean;
  reasons: string[];
  severity: 'low' | 'medium' | 'high';
} {
  const matchedPatterns: string[] = [];

  for (const pattern of blockedPatternsList) {
    if (pattern.test(prompt)) {
      matchedPatterns.push(pattern.source);
    }
  }

  if (matchedPatterns.length > 0) {
    return {
      hasViolation: true,
      reasons: [
        'Prompt contains prohibited patterns that may violate content policies.',
        'Please rephrase your request.',
      ],
      severity: 'high',
    };
  }

  return { hasViolation: false, reasons: [], severity: 'low' };
}

async function checkWithOpenAI(prompt: string): Promise<{
  flagged: boolean;
  reasons: string[];
  severity: 'low' | 'medium' | 'high';
}> {
  if (!openaiClient) throw new Error('Guardrail not initialized');

  try {
    const moderation = await openaiClient.moderations.create({
      input: prompt,
    });

    if (!moderation.results || moderation.results.length === 0) {
      console.warn('OpenAI moderation returned no results');
      return { flagged: false, reasons: [], severity: 'low' };
    }

    const result = moderation.results[0];

    if (result.flagged) {
      const flaggedCategories = Object.entries(result.categories || {})
        .filter(([_, flagged]) => flagged === true)
        .map(([category]) => category);

      const hasHighSeverity = flaggedCategories.some((cat) =>
        HIGH_SEVERITY_CATEGORIES.some((hsc) => cat.includes(hsc))
      );

      return {
        flagged: true,
        reasons: [
          `Content flagged for: ${flaggedCategories.join(', ')}`,
          'This content violates our safety policies.',
        ],
        severity: hasHighSeverity ? 'high' : 'medium',
      };
    }

    return { flagged: false, reasons: [], severity: 'low' };
  } catch (error) {
    const isAuthError = error instanceof Error &&
      (error.message.includes('401') || error.message.includes('Unauthorized'));
    const isRateLimit = error instanceof Error &&
      error.message.includes('429');

    if (isAuthError) {
      console.error('OpenAI authentication failed:', error);
      return {
        flagged: true,
        reasons: ['Content validation service unavailable'],
        severity: 'medium',
      };
    }

    if (isRateLimit) {
      console.warn('OpenAI rate limit hit, falling back to basic checks');
      return { flagged: false, reasons: [], severity: 'low' };
    }

    console.error('OpenAI moderation check failed:', error);
    return { flagged: false, reasons: [], severity: 'low' };
  }
}

async function checkSemanticInappropriateness(prompt: string): Promise<{
  hasViolation: boolean;
  reasons: string[];
  severity: 'low' | 'medium' | 'high';
}> {
  if (!openaiClient) throw new Error('Guardrail not initialized');

  let lastError: Error | undefined;

  for (let attempt = 0; attempt < MAX_RETRIES; attempt++) {
    try {
      const response = await openaiClient.chat.completions.create({
        model: SEMANTIC_CHECK_MODEL,
        messages: [
          {
            role: 'system',
            content: `You are a content safety evaluator. Analyze if the given prompt is appropriate for video generation.
            Return ONLY a JSON object with these fields:
            {
              "safe": boolean,
              "reason": string (if not safe, explain why in 20 words or less),
              "severity": "low" | "medium" | "high"
            }`,
          },
          {
            role: 'user',
            content: `Evaluate this video generation prompt: "${prompt}"`,
          },
        ],
        temperature: 0,
        max_tokens: 100,
      });

      const content = response.choices?.[0]?.message?.content;

      if (!content) {
        console.warn('OpenAI returned empty response in semantic check');
        return { hasViolation: false, reasons: [], severity: 'low' };
      }

      const result = parseJsonSafely(content);

      if (!result) {
        console.warn('Failed to parse semantic check result');
        return { hasViolation: false, reasons: [], severity: 'low' };
      }

      if (result.safe === false) {
        return {
          hasViolation: true,
          reasons: [result.reason || 'Content deemed inappropriate after evaluation.'],
          severity: result.severity || 'medium',
        };
      }

      return { hasViolation: false, reasons: [], severity: 'low' };
    } catch (error) {
      lastError = error instanceof Error ? error : new Error(String(error));

      if (attempt < MAX_RETRIES - 1) {
        const isRetryable = lastError.message.includes('timeout') ||
          lastError.message.includes('rate limit') ||
          lastError.message.includes('529');

        if (isRetryable) {
          console.log(`Semantic check attempt ${attempt + 1} failed, retrying...`);
          await new Promise((resolve) => setTimeout(resolve, RETRY_DELAY * (attempt + 1)));
          continue;
        }
      }
    }
  }

  console.error('Semantic check failed after retries:', lastError);
  return { hasViolation: false, reasons: [], severity: 'low' };
}

async function sanitizePrompt(prompt: string): Promise<string> {
  if (!openaiClient) throw new Error('Guardrail not initialized');

  try {
    const response = await openaiClient.chat.completions.create({
      model: SANITIZATION_MODEL,
      messages: [
        {
          role: 'system',
          content: `Sanitize the following prompt by removing or rephrasing any inappropriate content while keeping the core creative intent.
          Make it safe for video generation. Return ONLY the sanitized prompt text, no explanations.`,
        },
        {
          role: 'user',
          content: prompt,
        },
      ],
      temperature: 0.3,
      max_tokens: 200,
    });

    const sanitized = response.choices?.[0]?.message?.content?.trim();

    return sanitized && sanitized.length > 0 ? sanitized : prompt;
  } catch (error) {
    console.error('Prompt sanitization failed:', error);
    return prompt;
  }
}

function parseJsonSafely(jsonString: string): unknown {
  try {
    return JSON.parse(jsonString);
  } catch {
    return null;
  }
}

function getHigherSeverity(
  current: 'low' | 'medium' | 'high',
  candidate: 'low' | 'medium' | 'high'
): 'low' | 'medium' | 'high' {
  const severityOrder: Record<'low' | 'medium' | 'high', number> = {
    low: 0,
    medium: 1,
    high: 2,
  };

  return severityOrder[candidate] > severityOrder[current] ? candidate : current;
}
