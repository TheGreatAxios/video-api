import { ethers } from 'ethers';

export interface PaymentRequest {
  walletAddress: string;
  amount: number;
  jobId: string;
}

export interface PaymentResult {
  transactionHash: string;
  status: 'pending' | 'completed' | 'failed';
  from: string;
  to: string;
  amount: string;
  currency: string;
}

export interface X402Config {
  contractAddress: string;
  tokenAddress: string;
  privateKey: string;
  rpcUrl: string;
}

export interface FacilitatorConfig {
  baseFeePercentage: number;
  network: string;
  gasPriceStrategy: 'aggressive' | 'standard' | 'economy';
}

const FACILITATOR_ABI = [
  'function processPayment(address payer, uint256 amount, bytes32 jobId) external payable returns (bool)',
  'function refundPayment(bytes32 jobId) external returns (bool)',
  'function getPaymentStatus(bytes32 jobId) external view returns (bool processed, uint256 amount)',
  'event PaymentProcessed(address indexed payer, bytes32 indexed jobId, uint256 amount)',
] as const;

const ERC20_ABI = [
  'function approve(address spender, uint256 amount) external returns (bool)',
  'function allowance(address owner, address spender) external view returns (uint256)',
  'function transfer(address to, uint256 amount) external returns (bool)',
  'function balanceOf(address account) external view returns (uint256)',
  'function decimals() external view returns (uint8)',
] as const;

const TOKEN_DECIMALS = 18;
const DEFAULT_GAS_PRICE = '1';
const GAS_MULTIPLIERS = {
  aggressive: 130n,
  standard: 100n,
  economy: 80n,
} as const;

let provider: ethers.JsonRpcProvider | null = null;
let wallet: ethers.Wallet | null = null;
let tokenContract: ethers.Contract | null = null;

let config: X402Config = {
  contractAddress: '',
  tokenAddress: '',
  privateKey: '',
  rpcUrl: '',
};

let facilitatorConfig: FacilitatorConfig = {
  baseFeePercentage: 2.5,
  network: 'skale',
  gasPriceStrategy: 'standard',
};

export function initializeSkale(): void {
  const privateKey = process.env.PRIVATE_KEY;
  if (!privateKey) {
    throw new Error('PRIVATE_KEY environment variable is required');
  }

  if (!privateKey.startsWith('0x')) {
    throw new Error('PRIVATE_KEY must start with 0x');
  }

  if (privateKey.length !== 66) {
    throw new Error('PRIVATE_KEY must be 32 bytes (66 hex characters with 0x prefix)');
  }

  const rpcUrl = process.env.SKALE_RPC_URL;
  if (!rpcUrl) {
    throw new Error('SKALE_RPC_URL environment variable is required');
  }

  config = {
    contractAddress: process.env.X402_CONTRACT_ADDRESS || ethers.ZeroAddress,
    tokenAddress: process.env.X402_TOKEN_ADDRESS || ethers.ZeroAddress,
    privateKey,
    rpcUrl,
  };

  facilitatorConfig = {
    baseFeePercentage: 2.5,
    network: 'skale',
    gasPriceStrategy: 'standard',
  };

  provider = new ethers.JsonRpcProvider(config.rpcUrl);
  wallet = new ethers.Wallet(config.privateKey, provider);
  tokenContract = new ethers.Contract(
    config.tokenAddress,
    ERC20_ABI,
    wallet
  );
}

export async function processPayment(request: PaymentRequest): Promise<PaymentResult> {
  if (!wallet || !provider) {
    throw new Error('Skale not initialized. Call initializeSkale() first.');
  }

  const amountInTokens = convertToTokens(request.amount);
  const jobIdBytes32 = ethers.keccak256(ethers.toUtf8Bytes(request.jobId));

  const facilitator = new ethers.Contract(
    config.contractAddress,
    FACILITATOR_ABI,
    wallet
  );

  const gasPrice = await getOptimalGasPrice();
  const estimatedGas = await facilitator.processPayment.estimateGas(
    request.walletAddress,
    amountInTokens,
    jobIdBytes32,
    { value: 0n }
  );

  const tx = await facilitator.processPayment(
    request.walletAddress,
    amountInTokens,
    jobIdBytes32,
    {
      gasLimit: (estimatedGas * 120n) / 100n,
      gasPrice,
    }
  );

  const receipt = await tx.wait();

  return {
    transactionHash: tx.hash,
    status: receipt?.status === 1 ? 'completed' : 'failed',
    from: request.walletAddress,
    to: config.contractAddress,
    amount: request.amount.toString(),
    currency: 'USD',
  };
}

export async function checkAllowance(walletAddress: string, amount: number): Promise<boolean> {
  if (!tokenContract) throw new Error('Skale not initialized');

  try {
    const amountInTokens = convertToTokens(amount);
    const allowance = await tokenContract.allowance(
      walletAddress,
      config.contractAddress
    );

    return allowance >= amountInTokens;
  } catch (error) {
    console.error('Allowance check error:', error);
    return false;
  }
}

export async function getPaymentStatus(jobId: string): Promise<{
  processed: boolean;
  amount: string;
}> {
  if (!provider) throw new Error('Skale not initialized');

  try {
    const facilitator = new ethers.Contract(
      config.contractAddress,
      FACILITATOR_ABI,
      provider
    );

    const jobIdBytes32 = ethers.keccak256(ethers.toUtf8Bytes(jobId));
    const result = await facilitator.getPaymentStatus(jobIdBytes32);

    return {
      processed: result.processed,
      amount: result.amount.toString(),
    };
  } catch (error) {
    console.error('Payment status check error:', error);
    return { processed: false, amount: '0' };
  }
}

export async function refundPayment(jobId: string): Promise<string> {
  if (!wallet) throw new Error('Skale not initialized');

  try {
    const facilitator = new ethers.Contract(
      config.contractAddress,
      FACILITATOR_ABI,
      wallet
    );

    const jobIdBytes32 = ethers.keccak256(ethers.toUtf8Bytes(jobId));
    const gasPrice = await getOptimalGasPrice();

    const tx = await facilitator.refundPayment(jobIdBytes32, {
      gasPrice,
    });

    const receipt = await tx.wait();

    if (receipt?.status !== 1) {
      throw new Error('Refund transaction failed');
    }

    return tx.hash;
  } catch (error) {
    console.error('Refund error:', error);
    throw new Error(
      `Refund failed: ${error instanceof Error ? error.message : 'Unknown error'}`
    );
  }
}

export async function getBalance(walletAddress: string): Promise<{
  tokens: string;
  tokensFormatted: string;
  decimals: number;
}> {
  if (!tokenContract) throw new Error('Skale not initialized');

  try {
    const [balance, decimals] = await Promise.all([
      tokenContract.balanceOf(walletAddress),
      tokenContract.decimals(),
    ]);

    const formatted = ethers.formatUnits(balance, decimals);

    return {
      tokens: balance.toString(),
      tokensFormatted: formatted,
      decimals,
    };
  } catch (error) {
    console.error('Balance check error:', error);
    throw new Error('Failed to retrieve balance');
  }
}

async function getOptimalGasPrice(): Promise<bigint> {
  if (!provider) throw new Error('Skale not initialized');

  try {
    const feeData = await provider.getFeeData();

    if (!feeData.gasPrice) {
      return ethers.parseUnits(DEFAULT_GAS_PRICE, 'gwei');
    }

    const multiplier = GAS_MULTIPLIERS[facilitatorConfig.gasPriceStrategy] || GAS_MULTIPLIERS.standard;
    return (feeData.gasPrice * multiplier) / 100n;
  } catch (error) {
    console.error('Failed to get gas price:', error);
    return ethers.parseUnits(DEFAULT_GAS_PRICE, 'gwei');
  }
}

function convertToTokens(amountUSD: number): bigint {
  const tokenPriceInUSD = 1.0;
  const amountInTokens = (amountUSD / tokenPriceInUSD) * Math.pow(10, TOKEN_DECIMALS);
  return ethers.parseUnits(amountInTokens.toString(), TOKEN_DECIMALS);
}

function convertFromTokens(amountTokens: bigint): number {
  const tokenPriceInUSD = 1.0;
  const amount = Number(ethers.formatUnits(amountTokens, TOKEN_DECIMALS));
  return amount * tokenPriceInUSD;
}

export function getConfig(): X402Config & { facilitator: FacilitatorConfig } {
  return {
    ...config,
    facilitator: facilitatorConfig,
  };
}

export function setGasPriceStrategy(strategy: 'aggressive' | 'standard' | 'economy'): void {
  facilitatorConfig.gasPriceStrategy = strategy;
}

export function setBaseFeePercentage(percentage: number): void {
  if (percentage < 0 || percentage > 100) {
    throw new Error('Fee percentage must be between 0 and 100');
  }
  facilitatorConfig.baseFeePercentage = percentage;
}

export async function validateNetwork(): Promise<boolean> {
  if (!provider) throw new Error('Skale not initialized');

  try {
    const network = await provider.getNetwork();
    const chainId = Number(network.chainId);

    const skaleChainIds = [1294, 37084673, 39781078];

    return skaleChainIds.includes(chainId);
  } catch (error) {
    console.error('Network validation error:', error);
    return false;
  }
}
