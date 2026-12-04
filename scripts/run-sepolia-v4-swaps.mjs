import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import dotenv from "dotenv";
import {
  createPublicClient,
  createWalletClient,
  http,
  parseAbi,
  parseUnits,
  keccak256,
  encodeAbiParameters,
  formatEther
} from "viem";
import { sepolia } from "viem/chains";
import { privateKeyToAccount } from "viem/accounts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
dotenv.config({ path: path.join(ROOT, ".env") });

const SEPOLIA_RPC = process.env.SEPOLIA_RPC_URL || "https://ethereum-sepolia-rpc.publicnode.com";
const SEPOLIA_POOL_MANAGER = "0xE03A1074c86CFeDd5C142C4F04F1a1536e203543";
const DYNAMIC_FEE_FLAG = 0x800000;
const SQRT_PRICE_1_1 = 79228162514264337593543950336n; // 2^96 (1:1 price)
const MIN_SQRT_PRICE_PLUS_1 = 4295128740n;
const MAX_SQRT_PRICE_MINUS_1 = 1461446703485210103287273052203988822378723970341n;

const POOL_MANAGER_ABI = parseAbi([
  "function initialize((address currency0, address currency1, uint24 fee, int24 tickSpacing, address hooks) key, uint160 sqrtPriceX96) external returns (int24 tick)"
]);

async function signQuorumAlert({ hookAddr, poolId, newState, clauseHash, evidenceHash, hcsSeq, nonce, deadline, labA, labC }) {
  const domain = { name: "ClauseCoverHook", version: "1", chainId: 11155111, verifyingContract: hookAddr };
  const types = {
    ClauseCoverAlert: [
      { name: "poolId", type: "bytes32" },
      { name: "newState", type: "uint8" },
      { name: "clauseHash", type: "bytes32" },
      { name: "evidenceHash", type: "bytes32" },
      { name: "hcsSequence", type: "uint64" },
      { name: "nonce", type: "uint64" },
      { name: "deadline", type: "uint64" }
    ]
  };
  const message = { poolId, newState, clauseHash, evidenceHash, hcsSequence: hcsSeq, nonce, deadline };
  const sigA = await labA.signTypedData({ domain, types, primaryType: "ClauseCoverAlert", message });
  const sigC = await labC.signTypedData({ domain, types, primaryType: "ClauseCoverAlert", message });
  return [sigA, sigC];
}

async function main() {
  const pk = process.env.DEPLOYER_PRIVATE_KEY;
  if (!pk) throw new Error("DEPLOYER_PRIVATE_KEY missing");
  const deployer = privateKeyToAccount(pk.startsWith("0x") ? pk : `0x${pk}`);
  const labA = privateKeyToAccount(process.env.LAB_A_PRIVATE_KEY);
  const labC = privateKeyToAccount(process.env.LAB_C_PRIVATE_KEY);

  const transport = http(SEPOLIA_RPC);
  const publicClient = createPublicClient({ chain: sepolia, transport });
  const walletClient = createWalletClient({ account: deployer, chain: sepolia, transport });

  const sepoliaDep = JSON.parse(fs.readFileSync(path.join(ROOT, "deployments/sepolia-v4.json"), "utf8"));
  const hederaDep = JSON.parse(fs.readFileSync(path.join(ROOT, "deployments/hedera-testnet.json"), "utf8"));
  const hookAddr = sepoliaDep.clauseCoverHook.address;
  const flagshipClauseHash = hederaDep.liveProofs.policy3_flagship_ampleforth_live.clauseHash;

  const tokenArt = JSON.parse(fs.readFileSync(path.join(ROOT, "contracts/out/MockPoolToken.sol/MockPoolToken.json"), "utf8"));
  const routerArt = JSON.parse(fs.readFileSync(path.join(ROOT, "contracts/out/ClauseCoverV4Router.sol/ClauseCoverV4Router.json"), "utf8"));
  const hookArt = JSON.parse(fs.readFileSync(path.join(ROOT, "contracts/out/ClauseCoverHook.sol/ClauseCoverHook.json"), "utf8"));

  console.log("[v4 Live Swaps] Deployer:", deployer.address, "Bal:", formatEther(await publicClient.getBalance({ address: deployer.address })), "ETH");

  // 1. Deploy two 18-decimal ERC-20 test pool tokens + ClauseCoverV4Router
  const supply = parseUnits("1000000", 18);
  const txTokA = await walletClient.deployContract({
    abi: tokenArt.abi,
    bytecode: tokenArt.bytecode.object,
    args: ["ClauseCover USD", "ccUSD", 18, supply]
  });
  const rcptTokA = await publicClient.waitForTransactionReceipt({ hash: txTokA });

  const txTokB = await walletClient.deployContract({
    abi: tokenArt.abi,
    bytecode: tokenArt.bytecode.object,
    args: ["ClauseCover ETH", "ccETH", 18, supply]
  });
  const rcptTokB = await publicClient.waitForTransactionReceipt({ hash: txTokB });

  const txRouter = await walletClient.deployContract({
    abi: routerArt.abi,
    bytecode: routerArt.bytecode.object,
    args: [SEPOLIA_POOL_MANAGER]
  });
  const rcptRouter = await publicClient.waitForTransactionReceipt({ hash: txRouter });

  const tokA = rcptTokA.contractAddress;
  const tokB = rcptTokB.contractAddress;
  const routerAddr = rcptRouter.contractAddress;
  const [currency0, currency1] = tokA.toLowerCase() < tokB.toLowerCase() ? [tokA, tokB] : [tokB, tokA];
  console.log("[v4 Live Swaps] Deployed router:", routerAddr, "c0:", currency0, "c1:", currency1);

  const poolKey = {
    currency0,
    currency1,
    fee: DYNAMIC_FEE_FLAG,
    tickSpacing: 60,
    hooks: hookAddr
  };
  const poolId = keccak256(
    encodeAbiParameters(
      [
        {
          type: "tuple",
          components: [
            { name: "currency0", type: "address" },
            { name: "currency1", type: "address" },
            { name: "fee", type: "uint24" },
            { name: "tickSpacing", type: "int24" },
            { name: "hooks", type: "address" }
          ]
        }
      ],
      [poolKey]
    )
  );

  // 2. Initialize dynamic-fee pool on official Sepolia PoolManager with ClauseCoverHook!
  const initTx = await walletClient.writeContract({
    address: SEPOLIA_POOL_MANAGER,
    abi: POOL_MANAGER_ABI,
    functionName: "initialize",
    args: [poolKey, SQRT_PRICE_1_1]
  });
  await publicClient.waitForTransactionReceipt({ hash: initTx });
  console.log("[v4 Live Swaps] Initialized liquid dynamic-fee pool:", poolId, "tx:", initTx);

  // 3. Bind poolId to canonical flagship ENS clauseHash
  const bindTx = await walletClient.writeContract({
    address: hookAddr,
    abi: hookArt.abi,
    functionName: "bindPoolClause",
    args: [poolId, flagshipClauseHash, "clausecover.eth"]
  });
  await publicClient.waitForTransactionReceipt({ hash: bindTx });

  // 4. Approve router on both tokens & add deep concentrated liquidity [-600, 600]
  const maxUint = (1n << 255n) - 1n;
  const app0 = await walletClient.writeContract({ address: currency0, abi: tokenArt.abi, functionName: "approve", args: [routerAddr, maxUint] });
  const app1 = await walletClient.writeContract({ address: currency1, abi: tokenArt.abi, functionName: "approve", args: [routerAddr, maxUint] });
  await Promise.all([
    publicClient.waitForTransactionReceipt({ hash: app0 }),
    publicClient.waitForTransactionReceipt({ hash: app1 })
  ]);

  const addLiqTx = await walletClient.writeContract({
    address: routerAddr,
    abi: routerArt.abi,
    functionName: "addLiquidity",
    args: [
      poolKey,
      {
        tickLower: -600,
        tickUpper: 600,
        liquidityDelta: parseUnits("10000", 18),
        salt: "0x0000000000000000000000000000000000000000000000000000000000000001"
      }
    ]
  });
  const liqRcpt = await publicClient.waitForTransactionReceipt({ hash: addLiqTx });
  if (liqRcpt.status !== "success") throw new Error("addLiquidity reverted");
  console.log("[v4 Live Swaps] Added liquidity:", addLiqTx);

  // 5. LIVE SWAP #1 in CALM state (0.05% = 500 pips)
  const swapCalmTx = await walletClient.writeContract({
    address: routerAddr,
    abi: routerArt.abi,
    functionName: "swap",
    args: [
      poolKey,
      {
        zeroForOne: true,
        amountSpecified: -parseUnits("10", 18), // exact input 10 tokens
        sqrtPriceLimitX96: MIN_SQRT_PRICE_PLUS_1
      }
    ]
  });
  const calmRcpt = await publicClient.waitForTransactionReceipt({ hash: swapCalmTx });
  if (calmRcpt.status !== "success") throw new Error("CALM swap reverted");
  console.log("[v4 Live Swaps] Swap #1 (CALM 0.05% / 500 pips) succeeded:", swapCalmTx);

  // 6. Execute 2-of-3 EIP-712 Quorum Surge -> TRIGGERED (1.50% = 15000 pips, 30x LVR shield!)
  let shield = await publicClient.readContract({ address: hookAddr, abi: hookArt.abi, functionName: "getPoolShield", args: [poolId] });
  let deadline = BigInt(Math.floor(Date.now() / 1000) + 1800);
  const evTrig = keccak256("0x" + Buffer.from(`clausecover-triggered-swap-proof-${Date.now()}`).toString("hex"));
  const sigsTrig = await signQuorumAlert({
    hookAddr,
    poolId,
    newState: 2,
    clauseHash: flagshipClauseHash,
    evidenceHash: evTrig,
    hcsSeq: 6n,
    nonce: shield.nonce,
    deadline,
    labA,
    labC
  });
  const surgeTrigTx = await walletClient.writeContract({
    address: hookAddr,
    abi: hookArt.abi,
    functionName: "updatePoolRiskWithQuorum",
    args: [poolId, 2, flagshipClauseHash, evTrig, 6n, deadline, sigsTrig]
  });
  await publicClient.waitForTransactionReceipt({ hash: surgeTrigTx });
  console.log("[v4 Live Swaps] 2-of-3 Quorum -> TRIGGERED (1.50%):", surgeTrigTx);

  // 7. LIVE SWAP #2 in TRIGGERED state (1.50% = 15000 pips -> 30x dynamic fee override!)
  const swapTriggeredTx = await walletClient.writeContract({
    address: routerAddr,
    abi: routerArt.abi,
    functionName: "swap",
    args: [
      poolKey,
      {
        zeroForOne: false,
        amountSpecified: -parseUnits("10", 18),
        sqrtPriceLimitX96: MAX_SQRT_PRICE_MINUS_1
      }
    ]
  });
  const trigRcpt = await publicClient.waitForTransactionReceipt({ hash: swapTriggeredTx });
  if (trigRcpt.status !== "success") throw new Error("TRIGGERED swap reverted");
  console.log("[v4 Live Swaps] Swap #2 (TRIGGERED 1.50% / 15000 pips) succeeded:", swapTriggeredTx);

  // 8. Transition cleanly to ELEVATED (0.30% = 3000 pips) & execute LIVE SWAP #3 (proving all 3 fee regimes live!)
  shield = await publicClient.readContract({ address: hookAddr, abi: hookArt.abi, functionName: "getPoolShield", args: [poolId] });
  deadline = BigInt(Math.floor(Date.now() / 1000) + 1800);
  const evElev = keccak256("0x" + Buffer.from(`clausecover-elevated-swap-proof-${Date.now()}`).toString("hex"));
  const sigsElev = await signQuorumAlert({
    hookAddr,
    poolId,
    newState: 1,
    clauseHash: flagshipClauseHash,
    evidenceHash: evElev,
    hcsSeq: 6n,
    nonce: shield.nonce,
    deadline,
    labA,
    labC
  });
  const surgeElevTx = await walletClient.writeContract({
    address: hookAddr,
    abi: hookArt.abi,
    functionName: "updatePoolRiskWithQuorum",
    args: [poolId, 1, flagshipClauseHash, evElev, 6n, deadline, sigsElev]
  });
  await publicClient.waitForTransactionReceipt({ hash: surgeElevTx });

  const swapElevatedTx = await walletClient.writeContract({
    address: routerAddr,
    abi: routerArt.abi,
    functionName: "swap",
    args: [
      poolKey,
      {
        zeroForOne: true,
        amountSpecified: -parseUnits("5", 18),
        sqrtPriceLimitX96: MIN_SQRT_PRICE_PLUS_1
      }
    ]
  });
  const elevRcpt = await publicClient.waitForTransactionReceipt({ hash: swapElevatedTx });
  if (elevRcpt.status !== "success") throw new Error("ELEVATED swap reverted");
  console.log("[v4 Live Swaps] Swap #3 (ELEVATED 0.30% / 3000 pips) succeeded:", swapElevatedTx);

  const finalShield = await publicClient.readContract({ address: hookAddr, abi: hookArt.abi, functionName: "getPoolShield", args: [poolId] });
  console.log("[v4 Live Swaps] Final on-chain shield:", {
    state: Number(finalShield.state),
    swapsGuarded: Number(finalShield.swapsGuarded),
    surgeSwapsProtected: Number(finalShield.surgeSwapsProtected),
    nonce: Number(finalShield.nonce)
  });

  // Update deployments/sepolia-v4.json cleanly (keeping legacy usdcWethPool and promoting active liquid pool!)
  const updated = {
    ...sepoliaDep,
    router: {
      address: routerAddr,
      deployTx: txRouter,
      etherscanUrl: `https://sepolia.etherscan.io/address/${routerAddr}`
    },
    legacyUsdcWethPool: sepoliaDep.v4Pool,
    v4Pool: {
      pairLabel: "ccUSD / ccETH (Liquid v4 Proof Pool)",
      poolId,
      poolKey,
      initTx,
      bindClauseTx: bindTx,
      addLiquidityTx: addLiqTx,
      quorumTriggeredTx: surgeTrigTx,
      quorumElevationTx: surgeElevTx,
      activeFeePips: 3000,
      etherscanSurgeTxUrl: `https://sepolia.etherscan.io/tx/${surgeElevTx}`,
      liveSwaps: {
        calm_500pips: { txHash: swapCalmTx, feePips: 500, feePct: "0.05%", etherscanUrl: `https://sepolia.etherscan.io/tx/${swapCalmTx}` },
        triggered_15000pips: { txHash: swapTriggeredTx, feePips: 15000, feePct: "1.50%", etherscanUrl: `https://sepolia.etherscan.io/tx/${swapTriggeredTx}` },
        elevated_3000pips: { txHash: swapElevatedTx, feePips: 3000, feePct: "0.30%", etherscanUrl: `https://sepolia.etherscan.io/tx/${swapElevatedTx}` }
      },
      swapsGuarded: Number(finalShield.swapsGuarded),
      surgeSwapsProtected: Number(finalShield.surgeSwapsProtected)
    }
  };

  fs.writeFileSync(path.join(ROOT, "deployments/sepolia-v4.json"), JSON.stringify(updated, null, 2));
  console.log("[v4 Live Swaps] COMPLETE! Updated deployments/sepolia-v4.json");
}

main().catch((err) => {
  console.error("[v4 Live Swaps] ERROR:", err);
  process.exit(1);
});
