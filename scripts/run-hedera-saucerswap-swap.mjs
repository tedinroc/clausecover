import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import dotenv from "dotenv";
import { createPublicClient, createWalletClient, http, parseAbi, encodePacked } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { Hbar } from "@hiero-ledger/sdk";

import { createHederaClient, publishHcsMessage, HEDERA_TESTNET_CHAIN } from "../packages/hedera/index.mjs";
import { normalizePrivateKey } from "../packages/core/index.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
dotenv.config({ path: path.join(ROOT, ".env") });

const SAUCERSWAP_V2_ROUTER = "0x0000000000000000000000000000000000159398"; // 0.0.1414040
const WHBAR_EVM = "0x0000000000000000000000000000000000003aD2"; // 0.0.15058
const SAUCE_EVM = "0x0000000000000000000000000000000000120f46"; // 0.0.1183558
const SAUCE_TOKEN_ID = "0.0.1183558";

const SAUCERSWAP_ROUTER_ABI = parseAbi([
  "function exactInput((bytes path, address recipient, uint256 deadline, uint256 amountIn, uint256 amountOutMinimum) params) payable returns (uint256 amountOut)"
]);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const tinybarsToWeibars = (tb) => BigInt(tb) * 10_000_000_000n;

async function main() {
  const manifestPath = path.join(ROOT, "deployments/hedera-testnet.json");
  const dep = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
  const deployerKey = normalizePrivateKey(process.env.DEPLOYER_PRIVATE_KEY);
  const deployerAcct = privateKeyToAccount(deployerKey);

  const rpc = "https://testnet.hashio.io/api";
  const publicClient = createPublicClient({ chain: HEDERA_TESTNET_CHAIN, transport: http(rpc) });
  const walletDeployer = createWalletClient({ account: deployerAcct, chain: HEDERA_TESTNET_CHAIN, transport: http(rpc) });
  const hClient = createHederaClient(process.env.DEPLOYER_HEDERA_ACCOUNT_ID, deployerKey);
  hClient.setDefaultMaxTransactionFee(new Hbar(1));

  try {
    console.log("=== Executing REAL Live SaucerSwap V2 Treasury Hedge Swap (0.10 HBAR -> SAUCE via 0.0.1414040) ===");
    const swapInTinybars = 10_000_000n; // 0.10 HBAR
    const swapDeadline = BigInt(Math.floor(Date.now() / 1000) + 600);
    const swapPath = encodePacked(["address", "uint24", "address"], [WHBAR_EVM, 3000, SAUCE_EVM]);

    const sim = await publicClient.simulateContract({
      account: deployerAcct.address,
      address: SAUCERSWAP_V2_ROUTER,
      abi: SAUCERSWAP_ROUTER_ABI,
      functionName: "exactInput",
      args: [{ path: swapPath, recipient: deployerAcct.address, deadline: swapDeadline, amountIn: swapInTinybars, amountOutMinimum: 0n }],
      value: tinybarsToWeibars(swapInTinybars)
    });
    const expectedSauce = (Number(sim.result) / 1e6).toFixed(4);
    const minOut = (sim.result * 98n) / 100n; // 2% slippage protection
    console.log(`Dry-run verified: 0.10 HBAR -> ~${expectedSauce} SAUCE (minOut ${minOut})`);

    const gasPrice = await publicClient.getGasPrice();
    const swapTx = await walletDeployer.writeContract({
      address: SAUCERSWAP_V2_ROUTER,
      abi: SAUCERSWAP_ROUTER_ABI,
      functionName: "exactInput",
      args: [{ path: swapPath, recipient: deployerAcct.address, deadline: swapDeadline, amountIn: swapInTinybars, amountOutMinimum: minOut }],
      value: tinybarsToWeibars(swapInTinybars),
      gas: 1_100_000n,
      gasPrice
    });
    const swapRcpt = await publicClient.waitForTransactionReceipt({ hash: swapTx });
    if (swapRcpt.status !== "success") throw new Error("SaucerSwap V2 swap reverted! tx=" + swapTx);

    await sleep(4000);
    const tokResp = await (
      await fetch(
        `https://testnet.mirrornode.hedera.com/api/v1/accounts/${process.env.DEPLOYER_HEDERA_ACCOUNT_ID}/tokens?token.id=${SAUCE_TOKEN_ID}`
      )
    ).json();
    const sauceBalRaw = Number(tokResp?.tokens?.[0]?.balance || 0);
    const sauceFormatted = (sauceBalRaw / 1e6).toFixed(4);

    const hcsSwap = await publishHcsMessage(hClient, dep.hcsTopic.topicId, {
      type: "TREASURY_SAUCERSWAP_HEDGE",
      router: "0.0.1414040",
      pair: "WHBAR -> SAUCE (0.30% pool 0.0.2661057)",
      amountInHbar: "0.10",
      sauceReceived: expectedSauce,
      sauceBalanceAfter: sauceFormatted,
      txHash: swapTx
    });

    dep.liveProofs.saucerSwapV2_live_hedge_swap = {
      routerContractId: "0.0.1414040",
      routerEvmAddress: SAUCERSWAP_V2_ROUTER,
      pair: "WHBAR -> SAUCE (0.30% pool 0.0.2661057)",
      amountInHbar: "0.10",
      sauceReceived: expectedSauce,
      sauceBalanceAfter: sauceFormatted,
      gasUsed: swapRcpt.gasUsed.toString(),
      txHash: swapTx,
      hashscanTxUrl: `https://hashscan.io/testnet/transaction/${swapTx}`,
      hcsSequence: hcsSwap.sequenceNumber
    };
    fs.writeFileSync(manifestPath, JSON.stringify(dep, null, 2));
    console.log(`🎉 REAL SAUCERSWAP V2 SWAP SUCCESS! tx=${swapTx} | SAUCE=${sauceFormatted} | HCS Seq #${hcsSwap.sequenceNumber}`);
  } finally {
    hClient.close();
  }
}

main().catch((err) => {
  console.error("SaucerSwap swap failed:", err);
  process.exit(1);
});
