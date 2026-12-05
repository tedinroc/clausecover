import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import dotenv from "dotenv";
import {
  createPublicClient,
  createWalletClient,
  http,
  fallback,
  keccak256,
  encodeAbiParameters,
  concatHex,
  getAddress,
  parseAbi,
  parseUnits,
  formatEther,
  formatUnits,
  decodeEventLog,
  toHex
} from "viem";
import { sepolia } from "viem/chains";
import { privateKeyToAccount } from "viem/accounts";
import { computeCanonicalClauseHash, normalizePrivateKey } from "../packages/core/index.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
dotenv.config({ path: path.join(ROOT, ".env") });

const SEPOLIA_POOL_MANAGER = "0xE03A1074c86CFeDd5C142C4F04F1a1536e203543";
const CREATE2_DEPLOYER = "0x4e59b44847b379578588920cA78FbF26c0B4956C";
const REQUIRED_MASK = 0x2080n;
const ALL_HOOK_MASK = 0x3fffn;
const DYNAMIC_FEE_FLAG = 0x800000;
const SQRT_PRICE_1_1 = 79228162514264337593543950336n;
const MIN_SQRT_PRICE_PLUS_1 = 4295128740n;
const MAX_SQRT_PRICE_MINUS_1 = 1461446703485210103287273052203988822378723970341n;

const POOL_MANAGER_ABI = parseAbi([
  "function initialize((address currency0, address currency1, uint24 fee, int24 tickSpacing, address hooks) key, uint160 sqrtPriceX96) external returns (int24 tick)",
  "event Swap(bytes32 indexed id, address indexed sender, int128 amount0, int128 amount1, uint160 sqrtPriceX96, uint128 liquidity, int24 tick, uint24 fee)"
]);

const ERC20_ABI = parseAbi([
  "function approve(address spender, uint256 amount) external returns (bool)"
]);

function mineHookSalt(deployer, initCodeHash) {
  for (let i = 0n; i < 500_000n; i++) {
    const salt = toHex(i, { size: 32 });
    const preimage = concatHex(["0xff", deployer, salt, initCodeHash]);
    const hash = keccak256(preimage);
    const addrHex = "0x" + hash.slice(26);
    if ((BigInt(addrHex) & ALL_HOOK_MASK) === REQUIRED_MASK) {
      return { salt, address: getAddress(addrHex), iterations: Number(i + 1n) };
    }
  }
  throw new Error("Could not mine hook salt within 500k iterations");
}

async function signQuorumAlertV2({ hookAddr, poolId, newState, clauseHash, evidenceHash, hcsSeq, nonce, deadline, labA, labC }) {
  const domain = { name: "ClauseCoverHook", version: "2", chainId: 11155111, verifyingContract: hookAddr };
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

function decodeSwapProof(rcpt, hookAbi) {
  let swapEvt = null;
  let hookEvt = null;
  for (const log of rcpt.logs) {
    try {
      const d = decodeEventLog({ abi: POOL_MANAGER_ABI, data: log.data, topics: log.topics });
      if (d.eventName === "Swap") swapEvt = d.args;
    } catch {}
    try {
      const d = decodeEventLog({ abi: hookAbi, data: log.data, topics: log.topics });
      if (d.eventName === "SwapFeeApplied") hookEvt = d.args;
    } catch {}
  }
  return {
    gasUsed: rcpt.gasUsed.toString(),
    amount0: swapEvt ? Number(formatUnits(swapEvt.amount0, 18)).toFixed(6) : null,
    amount1: swapEvt ? Number(formatUnits(swapEvt.amount1, 18)).toFixed(6) : null,
    poolManagerFeePips: swapEvt ? Number(swapEvt.fee) : null,
    hookFeePips: hookEvt ? Number(hookEvt.feePips) : null,
    isToxicDirection: hookEvt ? Boolean(hookEvt.isToxicDirection) : null,
    zeroForOne: hookEvt ? Boolean(hookEvt.zeroForOne) : null
  };
}

async function main() {
  const deployer = privateKeyToAccount(normalizePrivateKey(process.env.DEPLOYER_PRIVATE_KEY));
  const labA = privateKeyToAccount(normalizePrivateKey(process.env.LAB_A_PRIVATE_KEY));
  const labB = privateKeyToAccount(normalizePrivateKey(process.env.LAB_B_PRIVATE_KEY));
  const labC = privateKeyToAccount(normalizePrivateKey(process.env.LAB_C_PRIVATE_KEY));

  const transport = fallback([
    http(process.env.SEPOLIA_RPC_URL || "https://ethereum-sepolia-rpc.publicnode.com"),
    http("https://sepolia.drpc.org")
  ]);
  const publicClient = createPublicClient({ chain: sepolia, transport });
  const walletClient = createWalletClient({ account: deployer, chain: sepolia, transport });

  const prevSepolia = JSON.parse(fs.readFileSync(path.join(ROOT, "deployments/sepolia-v4.json"), "utf8"));
  const hookArt = JSON.parse(fs.readFileSync(path.join(ROOT, "contracts/out/ClauseCoverHook.sol/ClauseCoverHook.json"), "utf8"));
  const routerArt = JSON.parse(fs.readFileSync(path.join(ROOT, "contracts/out/ClauseCoverV4Router.sol/ClauseCoverV4Router.json"), "utf8"));

  console.log("[v4 v2 Upgrade] Deployer:", deployer.address, "| Sepolia ETH:", formatEther(await publicClient.getBalance({ address: deployer.address })));

  // 1. Mine & deploy hardened ClauseCoverHook v2 via CREATE2 (0x2080 mask)
  const ctorArgs = encodeAbiParameters(
    [{ type: "address" }, { type: "address" }, { type: "address[3]" }],
    [SEPOLIA_POOL_MANAGER, deployer.address, [labA.address, labB.address, labC.address]]
  );
  const initCode = concatHex([hookArt.bytecode.object, ctorArgs]);
  const mined = mineHookSalt(CREATE2_DEPLOYER, keccak256(initCode));
  console.log(`[1] Mined Hook v2 CREATE2 address: ${mined.address} (salt=${mined.salt}, ${mined.iterations} hashes)`);

  let hookDeployTx = null;
  const existingCode = await publicClient.getCode({ address: mined.address });
  if (!existingCode || existingCode === "0x") {
    const callData = concatHex([mined.salt, initCode]);
    const estGas = await publicClient.estimateGas({ account: deployer.address, to: CREATE2_DEPLOYER, data: callData });
    hookDeployTx = await walletClient.sendTransaction({
      to: CREATE2_DEPLOYER,
      data: callData,
      gas: (estGas * 130n) / 100n
    });
    const rcpt = await publicClient.waitForTransactionReceipt({ hash: hookDeployTx });
    if (rcpt.status !== "success") throw new Error("Hook v2 deploy reverted!");
    console.log("    Deployed ClauseCoverHook v2! tx:", hookDeployTx, "gasUsed:", rcpt.gasUsed.toString());
  } else {
    console.log("    Hook v2 already deployed at", mined.address);
  }

  // 2. Reuse already-deployed hardened ClauseCoverV4Router v2 (deployed at 0xb9fd33b2a1059dc5dfaca23916193a007e85df50)
  const ALREADY_DEPLOYED_ROUTER = "0xb9fd33b2a1059dc5dfaca23916193a007e85df50";
  const ALREADY_DEPLOYED_ROUTER_TX = "0x1ff9d88c3e54b6aefcb87097881389a1580292158984199fedda3d0e5f329e04";
  const ALREADY_DEPLOYED_HOOK_TX = "0x05d7fd4140cc4de693e8e85a481fb57b979f82eb427a4bb970760a0d592d37b0";
  if (!hookDeployTx) hookDeployTx = ALREADY_DEPLOYED_HOOK_TX;
  let routerAddr = ALREADY_DEPLOYED_ROUTER;
  let routerDeployTx = ALREADY_DEPLOYED_ROUTER_TX;
  const existingRouterCode = await publicClient.getCode({ address: routerAddr });
  if (!existingRouterCode || existingRouterCode === "0x") {
    console.log("[2] Deploying Hardened ClauseCoverV4Router v2...");
    routerDeployTx = await walletClient.deployContract({
      abi: routerArt.abi,
      bytecode: routerArt.bytecode.object,
      args: [SEPOLIA_POOL_MANAGER]
    });
    const routerRcpt = await publicClient.waitForTransactionReceipt({ hash: routerDeployTx });
    if (routerRcpt.status !== "success") throw new Error("Router v2 deploy reverted!");
    routerAddr = routerRcpt.contractAddress;
  } else {
    console.log("[2] Reusing deployed Hardened ClauseCoverV4Router v2:", routerAddr);
  }

  // 3. Reuse existing ccUSD / ccETH pool tokens and approve new router
  const currency0 = prevSepolia.v4Pool.poolKey.currency0;
  const currency1 = prevSepolia.v4Pool.poolKey.currency1;
  const maxUint = (1n << 255n) - 1n;
  const app0 = await walletClient.writeContract({ address: currency0, abi: ERC20_ABI, functionName: "approve", args: [routerAddr, maxUint] });
  await publicClient.waitForTransactionReceipt({ hash: app0 });
  const app1 = await walletClient.writeContract({ address: currency1, abi: ERC20_ABI, functionName: "approve", args: [routerAddr, maxUint] });
  await publicClient.waitForTransactionReceipt({ hash: app1 });
  console.log("[3] Approved ccUSD & ccETH for ClauseCoverV4Router v2.");

  // 4. Initialize fresh dynamic-fee pool on official Sepolia PoolManager
  const poolKey = {
    currency0,
    currency1,
    fee: DYNAMIC_FEE_FLAG,
    tickSpacing: 60,
    hooks: mined.address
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
  // 4 & 5. Check if pool & clauseHash are already bound (idempotent resume)
  const existingShield = await publicClient.readContract({
    address: mined.address,
    abi: hookArt.abi,
    functionName: "getPoolShield",
    args: [poolId]
  });
  let initTx = "0x5fda4eff1b4512b07736bad604d9b93489eb10161ead3cfcd9484d360b81bd3d";
  let bindTx = "0x9687059a4e056d7fc3156c7c22826ce61a8514764285f736158fed219578b87f";
  const flagshipClauseText =
    "Triggers payout if Snapshot proposal 0x2375aab4f96bb5c4ca36b151e7c07b200dd6af00f5707af45a68f1c11bfb96d6 (Ampleforth: Distribution of DAO USDC funds to FORTH holders and ending DAO governance) closes in state 'closed' with the 'For' / approval option receiving strictly greater than 50% of total voting power before policy expiry.";
  const canonicalFlagshipHash = computeCanonicalClauseHash({
    clauseText: flagshipClauseText,
    allowedDomains: ["hub.snapshot.org", "snapshot.box", "snapshot.org"]
  });
  if (!existingShield.configured) {
    initTx = await walletClient.writeContract({
      address: SEPOLIA_POOL_MANAGER,
      abi: POOL_MANAGER_ABI,
      functionName: "initialize",
      args: [poolKey, SQRT_PRICE_1_1]
    });
    const initRcpt = await publicClient.waitForTransactionReceipt({ hash: initTx });
    if (initRcpt.status !== "success") throw new Error("Pool initialize reverted!");
    console.log("[4] Initialized v4 Dynamic-Fee Pool:", poolId, "tx:", initTx);

    bindTx = await walletClient.writeContract({
      address: mined.address,
      abi: hookArt.abi,
      functionName: "bindPoolClause",
      args: [poolId, canonicalFlagshipHash, "clausecover.eth", true, 86400n]
    });
    const bindRcpt = await publicClient.waitForTransactionReceipt({ hash: bindTx });
    if (bindRcpt.status !== "success") throw new Error("bindPoolClause reverted!");
    console.log("[5] Bound canonical clauseHash:", canonicalFlagshipHash, "tx:", bindTx);
  } else {
    console.log("[4-5] Pool & canonical clauseHash already initialized/bound on Sepolia:", poolId);
  }

  // 6. Add 10,000e18 liquidity via hardened router (caller-scoped salt + deadline)
  const deadline = BigInt(Math.floor(Date.now() / 1000) + 3600);
  const addLiqTx = await walletClient.writeContract({
    address: routerAddr,
    abi: routerArt.abi,
    functionName: "addLiquidity",
    args: [
      poolKey,
      { tickLower: -600, tickUpper: 600, liquidityDelta: parseUnits("10000", 18), salt: toHex(1, { size: 32 }) },
      deadline
    ]
  });
  const addLiqRcpt = await publicClient.waitForTransactionReceipt({ hash: addLiqTx });
  if (addLiqRcpt.status !== "success") throw new Error("addLiquidity reverted!");
  console.log("[6] Added 10,000e18 Liquidity! tx:", addLiqTx, "gasUsed:", addLiqRcpt.gasUsed.toString());

  // 7. Execute 4 REAL LIVE SWAPS proving directional LVR asymmetry + 30x fee delta!
  const swapAmtIn = -parseUnits("100", 18); // exactIn 100 tokens

  // Swap #1: CALM (0.05%) toxic direction
  const s1Tx = await walletClient.writeContract({
    address: routerAddr,
    abi: routerArt.abi,
    functionName: "swap",
    args: [poolKey, { zeroForOne: true, amountSpecified: swapAmtIn, sqrtPriceLimitX96: MIN_SQRT_PRICE_PLUS_1 }, parseUnits("90", 18), deadline],
    gas: 400_000n
  });
  const s1Rcpt = await publicClient.waitForTransactionReceipt({ hash: s1Tx });
  if (s1Rcpt.status !== "success") throw new Error("Swap #1 CALM reverted!");
  const s1Proof = decodeSwapProof(s1Rcpt, hookArt.abi);
  console.log("[7a] Swap #1 CALM (0.05%, zeroForOne=true):", s1Tx, s1Proof);

  // 2-of-3 EIP-712 Quorum Surge: CALM -> TRIGGERED
  const evTrig = keccak256(concatHex([canonicalFlagshipHash, toHex(7, { size: 32 })]));
  const sigsTrig = await signQuorumAlertV2({
    hookAddr: mined.address,
    poolId,
    newState: 2,
    clauseHash: canonicalFlagshipHash,
    evidenceHash: evTrig,
    hcsSeq: 7n,
    nonce: 0n,
    deadline,
    labA,
    labC
  });
  const surgeTrigTx = await walletClient.writeContract({
    address: mined.address,
    abi: hookArt.abi,
    functionName: "updatePoolRiskWithQuorum",
    args: [poolId, 2, canonicalFlagshipHash, evTrig, 7n, deadline, sigsTrig],
    gas: 220_000n
  });
  const surgeTrigRcpt = await publicClient.waitForTransactionReceipt({ hash: surgeTrigTx });
  if (surgeTrigRcpt.status !== "success") throw new Error("Surge TRIGGERED reverted!");
  console.log("[7b] 2-of-3 EIP-712 Quorum Surge -> TRIGGERED! tx:", surgeTrigTx, "gasUsed:", surgeTrigRcpt.gasUsed.toString());

  // Swap #2: TRIGGERED TOXIC DUMP (zeroForOne=true -> 1.50% = 15000 pips, 30x LVR SURGE!)
  const s2Tx = await walletClient.writeContract({
    address: routerAddr,
    abi: routerArt.abi,
    functionName: "swap",
    args: [poolKey, { zeroForOne: true, amountSpecified: swapAmtIn, sqrtPriceLimitX96: MIN_SQRT_PRICE_PLUS_1 }, parseUnits("90", 18), deadline],
    gas: 400_000n
  });
  const s2Rcpt = await publicClient.waitForTransactionReceipt({ hash: s2Tx });
  if (s2Rcpt.status !== "success") throw new Error("Swap #2 TRIGGERED Toxic reverted!");
  const s2Proof = decodeSwapProof(s2Rcpt, hookArt.abi);
  console.log("[7c] Swap #2 TRIGGERED TOXIC DUMP (1.50%, zeroForOne=true):", s2Tx, s2Proof);

  // Swap #3: TRIGGERED PEG-RESTORING COUNTER-FLOW (zeroForOne=false -> 0.05% = 500 pips, ASYMMETRIC LVR SHIELD!)
  const s3Tx = await walletClient.writeContract({
    address: routerAddr,
    abi: routerArt.abi,
    functionName: "swap",
    args: [poolKey, { zeroForOne: false, amountSpecified: swapAmtIn, sqrtPriceLimitX96: MAX_SQRT_PRICE_MINUS_1 }, parseUnits("90", 18), deadline],
    gas: 400_000n
  });
  const s3Rcpt = await publicClient.waitForTransactionReceipt({ hash: s3Tx });
  if (s3Rcpt.status !== "success") throw new Error("Swap #3 TRIGGERED Counter-Flow reverted!");
  const s3Proof = decodeSwapProof(s3Rcpt, hookArt.abi);
  console.log("[7d] Swap #3 TRIGGERED COUNTER-FLOW (0.05%, zeroForOne=false):", s3Tx, s3Proof);

  // 2-of-3 EIP-712 Transition: TRIGGERED -> ELEVATED
  const evElev = keccak256(concatHex([canonicalFlagshipHash, toHex(8, { size: 32 })]));
  const sigsElev = await signQuorumAlertV2({
    hookAddr: mined.address,
    poolId,
    newState: 1,
    clauseHash: canonicalFlagshipHash,
    evidenceHash: evElev,
    hcsSeq: 8n,
    nonce: 1n,
    deadline,
    labA,
    labC
  });
  const surgeElevTx = await walletClient.writeContract({
    address: mined.address,
    abi: hookArt.abi,
    functionName: "updatePoolRiskWithQuorum",
    args: [poolId, 1, canonicalFlagshipHash, evElev, 8n, deadline, sigsElev],
    gas: 220_000n
  });
  const surgeElevRcpt = await publicClient.waitForTransactionReceipt({ hash: surgeElevTx });
  if (surgeElevRcpt.status !== "success") throw new Error("Surge ELEVATED reverted!");
  console.log("[7e] 2-of-3 EIP-712 Transition -> ELEVATED! tx:", surgeElevTx, "gasUsed:", surgeElevRcpt.gasUsed.toString());

  // Swap #4: ELEVATED TOXIC DIR (0.30% = 3000 pips)
  const s4Tx = await walletClient.writeContract({
    address: routerAddr,
    abi: routerArt.abi,
    functionName: "swap",
    args: [poolKey, { zeroForOne: true, amountSpecified: swapAmtIn, sqrtPriceLimitX96: MIN_SQRT_PRICE_PLUS_1 }, parseUnits("90", 18), deadline],
    gas: 400_000n
  });
  const s4Rcpt = await publicClient.waitForTransactionReceipt({ hash: s4Tx });
  if (s4Rcpt.status !== "success") throw new Error("Swap #4 ELEVATED reverted!");
  const s4Proof = decodeSwapProof(s4Rcpt, hookArt.abi);
  console.log("[7f] Swap #4 ELEVATED TOXIC (0.30%, zeroForOne=true):", s4Tx, s4Proof);

  const manifest = {
    deployedAt: new Date().toISOString(),
    network: "ethereum-sepolia",
    chainId: 11155111,
    version: "2.0-directional-lvr-zero-sstore-ttl",
    poolManager: SEPOLIA_POOL_MANAGER,
    clauseCoverHook: {
      address: mined.address,
      salt: mined.salt,
      flagMaskHex: "0x2080",
      eip712Version: "2",
      deployTx: hookDeployTx,
      etherscanUrl: `https://sepolia.etherscan.io/address/${mined.address}`
    },
    v4Pool: {
      pairLabel: "ccUSD / ccETH (Hardened v2 Directional LVR Pool)",
      poolId,
      poolKey,
      clauseHash: canonicalFlagshipHash,
      ensPolicyName: "clausecover.eth",
      toxicZeroForOne: true,
      surgeTtlSec: 86400,
      initTx,
      bindClauseTx: bindTx,
      addLiquidityTx: addLiqTx,
      addLiquidityGas: addLiqRcpt.gasUsed.toString(),
      quorumTriggeredTx: surgeTrigTx,
      quorumTriggeredGas: surgeTrigRcpt.gasUsed.toString(),
      quorumElevationTx: surgeElevTx,
      quorumElevationGas: surgeElevRcpt.gasUsed.toString(),
      activeFeePips: 3000,
      etherscanSurgeTxUrl: `https://sepolia.etherscan.io/tx/${surgeElevTx}`,
      liveSwaps: {
        calm_500pips: {
          txHash: s1Tx,
          feePips: 500,
          feePct: "0.05%",
          direction: "TOXIC_DUMP (zeroForOne=true)",
          etherscanUrl: `https://sepolia.etherscan.io/tx/${s1Tx}`,
          ...s1Proof
        },
        triggered_toxic_15000pips: {
          txHash: s2Tx,
          feePips: 15000,
          feePct: "1.50%",
          direction: "TOXIC_DUMP (zeroForOne=true)",
          etherscanUrl: `https://sepolia.etherscan.io/tx/${s2Tx}`,
          ...s2Proof
        },
        triggered_counterflow_500pips: {
          txHash: s3Tx,
          feePips: 500,
          feePct: "0.05%",
          direction: "PEG_RESTORE_COUNTERFLOW (zeroForOne=false)",
          etherscanUrl: `https://sepolia.etherscan.io/tx/${s3Tx}`,
          ...s3Proof
        },
        elevated_3000pips: {
          txHash: s4Tx,
          feePips: 3000,
          feePct: "0.30%",
          direction: "TOXIC_DUMP (zeroForOne=true)",
          etherscanUrl: `https://sepolia.etherscan.io/tx/${s4Tx}`,
          ...s4Proof
        }
      },
      swapsGuarded: 4,
      surgeSwapsProtected: 2
    },
    router: {
      address: routerAddr,
      deployTx: routerDeployTx,
      version: "2.0-caller-scoped-salt-deadline-slippage",
      etherscanUrl: `https://sepolia.etherscan.io/address/${routerAddr}`
    },
    tribunalLabs: [labA.address, labB.address, labC.address]
  };

  fs.writeFileSync(path.join(ROOT, "deployments/sepolia-v4.json"), JSON.stringify(manifest, null, 2));
  const envPath = path.join(ROOT, ".env");
  if (fs.existsSync(envPath)) {
    let envTxt = fs.readFileSync(envPath, "utf8");
    envTxt = envTxt.replace(/^SEPOLIA_CLAUSECOVER_HOOK=.*$/m, `SEPOLIA_CLAUSECOVER_HOOK=${mined.address}`);
    fs.writeFileSync(envPath, envTxt);
  }
  console.log("\n🎉 SEPOLIA UNISWAP V4 V2 UPGRADE COMPLETE! Remaining ETH:", formatEther(await publicClient.getBalance({ address: deployer.address })));
}

main().catch((err) => {
  console.error("Sepolia v4 v2 upgrade failed:", err);
  process.exit(1);
});
