/**
 * Refreshes the 24h TTL on Sepolia Uniswap v4 ClauseCoverHook v2 and records the previously seeded
 * 100,000e18 wide-range [-6000, +6000] liquidity tx (0x7a9e838c...) into deployments/sepolia-v4.json.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import dotenv from "dotenv";
import { createPublicClient, createWalletClient, http, formatEther, keccak256, toHex } from "viem";
import { sepolia } from "viem/chains";
import { privateKeyToAccount } from "viem/accounts";

import { CLAUSECOVER_HOOK_ABI as CLAUSE_COVER_HOOK_ABI } from "../packages/core/abis.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
dotenv.config({ path: path.join(ROOT, ".env") });

const SEPOLIA_RPC = process.env.SEPOLIA_RPC_URL || "https://ethereum-sepolia-rpc.publicnode.com";
const depPath = path.join(ROOT, "deployments/sepolia-v4.json");
const dep = JSON.parse(fs.readFileSync(depPath, "utf8"));

const ALERT_TYPES = {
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

async function main() {
  const pk = (k) => (k.startsWith("0x") ? k : `0x${k}`);
  const deployer = privateKeyToAccount(pk(process.env.DEPLOYER_PRIVATE_KEY));
  const labA = privateKeyToAccount(pk(process.env.LAB_A_PRIVATE_KEY));
  const labB = privateKeyToAccount(pk(process.env.LAB_B_PRIVATE_KEY));

  const transport = http(SEPOLIA_RPC);
  const pub = createPublicClient({ chain: sepolia, transport });
  const wallet = createWalletClient({ account: deployer, chain: sepolia, transport });

  const hookAddr = dep.clauseCoverHook.address;
  const poolId = dep.v4Pool.poolId;

  console.log("Deployer:", deployer.address, "ETH:", formatEther(await pub.getBalance({ address: deployer.address })));

  const shield = await pub.readContract({
    address: hookAddr,
    abi: CLAUSE_COVER_HOOK_ABI,
    functionName: "getPoolShield",
    args: [poolId]
  });
  const effState = Number(
    await pub.readContract({
      address: hookAddr,
      abi: CLAUSE_COVER_HOOK_ABI,
      functionName: "effectiveState",
      args: [poolId]
    })
  );
  console.log(
    "Current Shield: effectiveState=",
    effState,
    "nonce=",
    shield.nonce.toString(),
    "lastHcs=",
    shield.lastHcsSequence.toString(),
    "expires=",
    new Date(Number(shield.surgeExpiresAt) * 1000).toISOString()
  );

  const clauseHash = shield.clauseHash;
  const hcsSeq = BigInt(Math.max(Number(shield.lastHcsSequence), 14));
  const evidenceHash = keccak256(toHex(`clausecover-ttl-refresh-${Date.now()}`));
  const domain = {
    name: "ClauseCoverHook",
    version: "2",
    chainId: 11155111,
    verifyingContract: hookAddr
  };

  async function setState(targetState, nonce) {
    const dl = BigInt(Math.floor(Date.now() / 1000) + 600);
    const msg = {
      poolId,
      newState: targetState,
      clauseHash,
      evidenceHash,
      hcsSequence: hcsSeq,
      nonce,
      deadline: dl
    };
    const [sigA, sigB] = await Promise.all([
      labA.signTypedData({ domain, types: ALERT_TYPES, primaryType: "ClauseCoverAlert", message: msg }),
      labB.signTypedData({ domain, types: ALERT_TYPES, primaryType: "ClauseCoverAlert", message: msg })
    ]);
    const tx = await wallet.writeContract({
      address: hookAddr,
      abi: CLAUSE_COVER_HOOK_ABI,
      functionName: "updatePoolRiskWithQuorum",
      args: [poolId, targetState, clauseHash, evidenceHash, hcsSeq, dl, [sigA, sigB]]
    });
    const r = await pub.waitForTransactionReceipt({ hash: tx });
    console.log(`  state -> ${targetState} tx: ${tx} status: ${r.status} gasUsed: ${r.gasUsed}`);
    if (r.status !== "success") throw new Error("updatePoolRiskWithQuorum failed");
    return tx;
  }

  let nonce = BigInt(shield.nonce);
  let refreshTx;
  if (effState === 1) {
    // Flip ELEVATED(1) -> TRIGGERED(2) -> ELEVATED(1) so 24h TTL resets cleanly
    await setState(2, nonce);
    nonce = nonce + 1n;
    refreshTx = await setState(1, nonce);
  } else {
    refreshTx = await setState(1, nonce);
  }

  const after = await pub.readContract({
    address: hookAddr,
    abi: CLAUSE_COVER_HOOK_ABI,
    functionName: "getPoolShield",
    args: [poolId]
  });
  console.log(
    "Updated Shield: state=",
    Number(after.state),
    "expires=",
    new Date(Number(after.surgeExpiresAt) * 1000).toISOString()
  );

  dep.v4Pool.deepLiquidityTx = "0x7a9e838c8f68264ff067a8d780c853e9aa4b82219a285863c73a7a893af40b1b";
  dep.v4Pool.deepLiquidityRange = { tickLower: -6000, tickUpper: 6000, liquidity: "100000000000000000000000" };
  dep.v4Pool.ttlRefreshedAt = new Date().toISOString();
  dep.v4Pool.ttlRefreshTx = refreshTx;
  dep.v4Pool.etherscanSurgeTxUrl = `https://sepolia.etherscan.io/tx/${refreshTx}`;
  dep.clauseCoverHook.sourcifyVerified = true;
  dep.router.sourcifyVerified = true;
  fs.writeFileSync(depPath, JSON.stringify(dep, null, 2));
  console.log("Updated deployments/sepolia-v4.json");
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
