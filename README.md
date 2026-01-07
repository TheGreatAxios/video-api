# X402 Video Generation API

An advanced Hono-based server for AI video generation using multiple chained models, with content guardrails, dynamic pricing via Faremeter, and Skale blockchain integration.

## Features

- **Multi-Model Video Chaining**: Orchestrates between Stable Video Diffusion, AnimateDiff, ZeroScope V2, and ModelScope
- **Content Guardrails**: Advanced safety filtering using OpenAI Moderation API + custom rules
- **Dynamic Pricing**: Faremeter-based pricing that adjusts based on demand, complexity, and processing time
- **Skale Integration**: X402X facilitator for blockchain-based payments
- **Configurable Output**: Videos between 3-10 seconds with multiple quality/style options

## Installation

```bash
bun install
```

## Configuration

Copy `.env.example` to `.env` and fill in your API keys:

```bash
cp .env.example .env
```

Required environment variables:
- `REPLICATE_API_TOKEN`: Your Replicate API token
- `OPENAI_API_KEY`: Your OpenAI API key for guardrails
- `REDIS_URL`: Redis connection URL (optional)
- `SKALE_RPC_URL`: Skale network RPC URL
- `X402_CONTRACT_ADDRESS`: X402 contract address on Skale
- `X402_TOKEN_ADDRESS`: Token contract address
- `PRIVATE_KEY`: Wallet private key for transactions

## Running

Development mode with hot reload:
```bash
bun run dev
```

Production mode:
```bash
bun run start
```

## API Endpoints

### GET /
Returns API information and available endpoints.

### GET /health
Health check endpoint.

### GET /api/models
Returns available video generation models and their capabilities.

Response:
```json
{
  "models": [
    {
      "id": "stable-video",
      "name": "Stable Video Diffusion",
      "description": "High-quality video generation from images",
      "capabilities": ["img2vid"],
      "maxDuration": 4
    }
  ]
}
```

### POST /api/price
Estimate the price for a video generation request.

Request body:
```json
{
  "prompt": "A beautiful sunset over mountains",
  "duration": 5,
  "models": ["stable-video", "animate-diff"],
  "style": "cinematic",
  "quality": "high"
}
```

Response:
```json
{
  "estimatedPrice": 0.75,
  "breakdown": {
    "basePrice": 0.25,
    "durationMultiplier": 1.0,
    "modelMultiplier": 1.35,
    "qualityMultiplier": 1.5,
    "styleMultiplier": 1.2,
    "demandMultiplier": 1.0,
    "complexityMultiplier": 1.0
  },
  "currency": "USD",
  "validFor": 300
}
```

### POST /api/generate
Submit a video generation request.

Request body:
```json
{
  "prompt": "A serene beach at sunset with gentle waves",
  "duration": 6,
  "models": ["zeroscope", "animate-diff"],
  "style": "cinematic",
  "quality": "high",
  "walletAddress": "0x742d35Cc6634C0532925a3b844Bc9e7595f0bEb"
}
```

Response:
```json
{
  "jobId": "550e8400-e29b-41d4-a716-446655440000",
  "status": "processing",
  "estimatedPrice": 0.85,
  "estimatedTime": 45000,
  "checkStatus": "/api/status/550e8400-e29b-41d4-a716-446655440000"
}
```

### GET /api/status/:jobId
Check the status of a generation job.

Response:
```json
{
  "id": "550e8400-e29b-41d4-a716-446655440000",
  "status": "completed",
  "createdAt": 1234567890,
  "result": {
    "videoUrl": "https://cdn.example.com/video.mp4",
    "metadata": {
      "modelsUsed": ["zeroscope", "animate-diff"],
      "totalDuration": 6,
      "resolution": "1024x576",
      "fps": 24
    },
    "finalPrice": 0.85,
    "payment": {
      "transactionHash": "0xabc123...",
      "status": "completed"
    }
  }
}
```

### GET /api/jobs
List all jobs (for monitoring).

## Content Guardrails

The API includes comprehensive safety measures:

1. **Blocked Terms**: Immediate rejection of prohibited content
2. **Pattern Matching**: Detection of harmful request patterns
3. **OpenAI Moderation**: Advanced semantic analysis
4. **Semantic Evaluation**: GPT-4 based appropriateness checking
5. **Prompt Sanitization**: Automatic refinement of flagged content

Categories filtered:
- Sexually explicit content
- Violence and gore
- Illegal activities
- Hate speech and discrimination
- Self-harm and suicide
- Child exploitation
- Harassment
- Copyright infringement

## Pricing Model

Prices are dynamically calculated based on:

- **Base Price**: $0.05 per second of video
- **Duration**: Multipliers for longer videos
- **Model Selection**: Different costs per model
- **Quality**: standard (1x), high (1.5x), ultra (2.5x)
- **Style**: Various style multipliers
- **Demand**: Real-time market conditions
- **Complexity**: Prompt complexity analysis
- **Processing Time**: Adjustments for actual compute time

## Skale Blockchain Integration

The X402X facilitator handles:

- Token-based payments
- Transaction processing
- Payment status tracking
- Refunds for failed jobs
- Balance checking
- Allowance validation

## Testing

Run the test suite:
```bash
bun test
```

## Model Capabilities

| Model | Type | Max Duration | Best For |
|-------|------|--------------|----------|
| Stable Video Diffusion | img2vid | 4s | High quality from images |
| AnimateDiff | txt2vid | 8s | Animated content |
| ZeroScope V2 | txt2vid | 10s | Watermark-free, cinematic |
| ModelScope | txt2vid | 6s | Fast generation |

## Style Options

- `realistic`: Photorealistic, highly detailed
- `anime`: Anime/Studio Ghibli style
- `3d`: 3D render, Pixar-style
- `cinematic`: Dramatic lighting, film grain
- `artistic`: Oil painting, impressionist

## Quality Options

- `standard`: 512x512, 15 FPS
- `high`: 1024x576, 24 FPS
- `ultra`: 1920x1080, 30 FPS

## License

MIT
