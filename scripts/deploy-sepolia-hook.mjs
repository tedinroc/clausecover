import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import dotenv from "dotenv";
import {
  createPublicClient,
  createWalletClient,
  http,
  keccak256,
  encodeAbiParameters,
  concatHex,
  getAddress,
  parseAbi,
  toHex
} from "viem";
import { sepolia } from "viem/chains";
import { privateKeyToAccount } from "viem/accounts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
dotenv.config({ path: path.join(ROOT, ".env") });

// Official Ethereum Sepolia Uniswap v4 & Token Addresses (verified live)
const SEPOLIA_POOL_MANAGER = "0xE03A1074c86CFeDd5C142C4F04F1a1536e203543";
const SEPOLIA_USDC = "0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238";
const SEPOLIA_WETH = "0xfFf9976782d46CC05630D1f6eBAb18b2324d6B14";
const CREATE2_DEPLOYER = "0x4e59b44847b379578588920cA78FbF26c0B4956C";

// Required Uniswap v4 hook permission bitmask: BEFORE_INITIALIZE (1<<13 = 0x2000) | BEFORE_SWAP (1<<7 = 0x0080)
const REQUIRED_MASK = 0x2080n;
const ALL_HOOK_MASK = 0x3fffn;

const POOL_MANAGER_ABI = parseAbi([
  "function initialize((address currency0, address currency1, uint24 fee, int24 tickSpacing, address hooks) key, uint160 sqrtPriceX96) returns (int24 tick)"
]);

function mineHookSalt(deployer, initCodeHash) {
  for (let i = 0n; i < 500_000n; i++) {
    const salt = toHex(i, { size: 32 });
    const preimage = concatHex(["0xff", deployer, salt, initCodeHash]);
    const hash = keccak256(preimage);
    const addrHex = "0x" + hash.slice(26);
    const low14 = BigInt(addrHex) & ALL_HOOK_MASK;
    if (low14 === REQUIRED_MASK) {
      return { salt, address: getAddress(addrHex), iterations: Number(i + 1n) };
    }
  }
  throw new Error("Could not mine hook salt within 500k iterations");
}

async function main() {
  const pk = process.env.DEPLOYER_PRIVATE_KEY;
  const labAKey = process.env.LAB_A_PRIVATE_KEY;
  const labBKey = process.env.LAB_B_PRIVATE_KEY;
  const labCKey = process.env.LAB_C_PRIVATE_KEY;
  if (!pk || !labAKey || !labBKey || !labCKey) {
    throw new Error("Run deploy:hedera first so DEPLOYER and LAB_A/B/C keys exist in .env");
  }

  const deployer = privateKeyToAccount(pk.startsWith("0x") ? pk : `0x${pk}`);
  const labA = privateKeyToAccount(labAKey);
  const labB = privateKeyToAccount(labBKey);
  const labC = privateKeyToAccount(labCKey);

  const transport = http("https://ethereum-sepolia-rpc.publicnode.com");
  const publicClient = createPublicClient({ chain: sepolia, transport });
  const walletClient = createWalletClient({ account: deployer, chain: sepolia, transport });

  const artifact = JSON.parse(
    fs.readFileSync(path.join(ROOT, "contracts/out/ClauseCoverHook.sol/ClauseCoverHook.json"), "utf8")
  );
  const ctorArgs = encodeAbiParameters(
    [{ type: "address" }, { type: "address" }, { type: "address[3]" }],
    [SEPOLIA_POOL_MANAGER, deployer.address, [labA.address, labB.address, labC.address]]
  );
  const initCode = concatHex([artifact.bytecode.object, ctorArgs]);
  const initCodeHash = keccak256(initCode);

  console.log("=== 1. Mining CREATE2 Salt for Uniswap v4 Hook Flag Mask 0x2080 ===");
  const mined = mineHookSalt(CREATE2_DEPLOYER, initCodeHash);
  console.log(`Mined in ${mined.iterations} hashes -> Hook Address: ${mined.address} (salt=${mined.salt})`);

  const existingCode = await publicClient.getCode({ address: mined.address });
  let deployTx = null;
  if (!existingCode || existingCode === "0x") {
    console.log("=== 2. Simulating & Deploying ClauseCoverHook via CREATE2 Proxy on Ethereum Sepolia ===");
    const callData = concatHex([mined.salt, initCode]);
    const sim = await publicClient.call({
      account: deployer.address,
      to: CREATE2_DEPLOYER,
      data: callData
    });
    const estGas = await publicClient.estimateGas({
      account: deployer.address,
      to: CREATE2_DEPLOYER,
      data: callData
    });
    console.log("CREATE2 dry-run returned address:", sim.data, "| estimated gas:", estGas.toString());
    deployTx = await walletClient.sendTransaction({
      to: CREATE2_DEPLOYER,
      data: callData,
      gas: (estGas * 135n) / 100n
    });
    const rcpt = await publicClient.waitForTransactionReceipt({ hash: deployTx });
    console.log("Deployed ClauseCoverHook! tx:", deployTx, "status:", rcpt.status);
  } else {
    console.log("ClauseCoverHook already deployed at", mined.address);
  }

  const hookCode = await publicClient.getCode({ address: mined.address });
  if (!hookCode || hookCode === "0x") throw new Error("CREATE2 deployment failed — no code at hook address");

  console.log("=== 3. Initializing Live Uniswap v4 Dynamic-Fee Pool (USDC/WETH) on Official Sepolia PoolManager ===");
  const poolKey = {
    currency0: SEPOLIA_USDC,
    currency1: SEPOLIA_WETH,
    fee: 0x800000, // DYNAMIC_FEE_FLAG
    tickSpacing: 60,
    hooks: mined.address
  };
  const poolId = await publicClient.readContract({
    address: mined.address,
    abi: artifact.abi,
    functionName: "computePoolId",
    args: [poolKey]
  });

  // 1:1 sqrtPriceX96 = 2^96 = 79228162514264337593543950336
  const initPoolTx = await walletClient.writeContract({
    address: SEPOLIA_POOL_MANAGER,
    abi: POOL_MANAGER_ABI,
    functionName: "initialize",
    args: [poolKey, 79228162514264337593543950336n],
    gas: 500_000n
  });
  await publicClient.waitForTransactionReceipt({ hash: initPoolTx });
  console.log("Uniswap v4 Pool Initialized! poolId:", poolId, "tx:", initPoolTx);

  // Bind pool to Flagship Ampleforth DAO Policy ClauseHash from Hedera deployment!
  const hederaDep = JSON.parse(fs.readFileSync(path.join(ROOT, "deployments/hedera-testnet.json"), "utf8"));
  const flagshipHash = hederaDep.liveProofs.policy3_flagship_ampleforth_live.clauseHash;
  const bindTx = await walletClient.writeContract({
    address: mined.address,
    abi: artifact.abi,
    functionName: "bindPoolClause",
    args: [poolId, flagshipHash, "clausecover.eth"]
  });
  await publicClient.waitForTransactionReceipt({ hash: bindTx });
  console.log("Pool bound to flagship ENS clauseHash:", flagshipHash, "tx:", bindTx);

  console.log("=== 4. Executing Real 2-of-3 EIP-712 Lab Quorum Fee Surge (CALM 0.05% -> ELEVATED 0.30%) ===");
  const domain = {
    name: "ClauseCoverHook",
    version: "1",
    chainId: 11155111,
    verifyingContract: mined.address
  };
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
  const evidenceHash = keccak256("0x" + Buffer.from("ampleforth-dao-vote-active-monitoring").toString("hex"));
  const hcsSeq = BigInt(hederaDep.liveProofs.policy3_flagship_ampleforth_live.hcsPreregistrationSeq || 1);
  const deadline = BigInt(Math.floor(Date.now() / 1000) + 3600);
  const message = {
    poolId,
    newState: 1, // ELEVATED -> 0.30% LP shield while live weekend vote is open
    clauseHash: flagshipHash,
    evidenceHash,
    hcsSequence: hcsSeq,
    nonce: 0n,
    deadline
  };

  const sigA = await labA.signTypedData({ domain, types, primaryType: "ClauseCoverAlert", message });
  const sigB = await labB.signTypedData({ domain, types, primaryType: "ClauseCoverAlert", message });

  const surgeTx = await walletClient.writeContract({
    address: mined.address,
    abi: artifact.abi,
    functionName: "updatePoolRiskWithQuorum",
    args: [poolId, 1, flagshipHash, evidenceHash, hcsSeq, deadline, [sigA, sigB]]
  });
  await publicClient.waitForTransactionReceipt({ hash: surgeTx });
  const activeFee = await publicClient.readContract({
    address: mined.address,
    abi: artifact.abi,
    functionName: "getActiveFee",
    args: [poolId]
  });
  console.log("LIVE SEPOLIA 2-of-3 EIP-712 ATTESTATION EXECUTED! Active Pool Fee:", activeFee, "pips (3000 = 0.30%) tx:", surgeTx);

  const output = {
    deployedAt: new Date().toISOString(),
    network: "ethereum-sepolia",
    chainId: 11155111,
    poolManager: SEPOLIA_POOL_MANAGER,
    clauseCoverHook: {
      address: mined.address,
      salt: mined.salt,
      deployTx,
      etherscanUrl: `https://sepolia.etherscan.io/address/${mined.address}`
    },
    v4Pool: {
      poolId,
      poolKey,
      initTx: initPoolTx,
      bindClauseTx: bindTx,
      quorumElevationTx: surgeTx,
      activeFeePips: Number(activeFee),
      etherscanSurgeTxUrl: `https://sepolia.etherscan.io/tx/${surgeTx}`
    }
  };
  fs.writeFileSync(path.join(ROOT, "deployments/sepolia-v4.json"), JSON.stringify(output, null, 2));

  // Save SEPOLIA_CLAUSECOVER_HOOK to .env
  const envPath = path.join(ROOT, ".env");
  let envTxt = fs.readFileSync(envPath, "utf8");
  envTxt = /SEPOLIA_CLAUSECOVER_HOOK=/.test(envTxt)
    ? envTxt.replace(/^SEPOLIA_CLAUSECOVER_HOOK=.*$/m, `SEPOLIA_CLAUSECOVER_HOOK=${mined.address}`)
    : envTxt + `\nSEPOLIA_CLAUSECOVER_HOOK=${mined.address}\n`;
  fs.writeFileSync(envPath, envTxt, { mode: 0o600 });
  console.log("Saved deployments/sepolia-v4.json cleanly!");
}

main().catch((err) => {
  console.error("SEPOLIA DEPLOY ERROR:", err);
  process.exit(1);
});
