import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import crypto from "node:crypto";
import dotenv from "dotenv";
import {
  createPublicClient,
  createWalletClient,
  http,
  namehash,
  encodeFunctionData,
  parseAbi,
  formatEther
} from "viem";
import { mainnet } from "viem/chains";
import { privateKeyToAccount } from "viem/accounts";
import {
  MAINNET_ETH_REGISTRAR_CONTROLLER,
  MAINNET_PUBLIC_RESOLVER,
  buildCanonicalEnsRecords
} from "../packages/ens/index.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
dotenv.config({ path: path.join(ROOT, ".env") });

const CONTROLLER_ABI = parseAbi([
  "function available(string name) view returns (bool)",
  "function rentPrice(string name, uint256 duration) view returns ((uint256 base, uint256 premium))",
  "function makeCommitment(string name, address owner, uint256 duration, bytes32 secret, address resolver, bytes[] data, bool reverseRecord, uint16 ownerControlledFuses) pure returns (bytes32)",
  "function commit(bytes32 commitment)",
  "function register(string name, address owner, uint256 duration, bytes32 secret, address resolver, bytes[] data, bool reverseRecord, uint16 ownerControlledFuses) payable"
]);

const RESOLVER_ABI = parseAbi([
  "function setAddr(bytes32 node, address a)",
  "function setText(bytes32 node, string key, string value)",
  "function multicall(bytes[] data) returns (bytes[] results)"
]);

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function main() {
  const nameLabel = (process.env.MAINNET_ENS_LABEL || "clausecover").replace(/\.eth$/i, "");
  const fullName = `${nameLabel}.eth`;
  const durationSec = 31_536_000n; // 1 year
  const pk = process.env.DEPLOYER_PRIVATE_KEY;
  if (!pk) throw new Error("Missing DEPLOYER_PRIVATE_KEY in .env");

  const account = privateKeyToAccount(pk.startsWith("0x") ? pk : `0x${pk}`);
  const transport = http("https://ethereum-rpc.publicnode.com");
  const publicClient = createPublicClient({ chain: mainnet, transport });
  const walletClient = createWalletClient({ account, chain: mainnet, transport });

  const hederaDep = fs.existsSync(path.join(ROOT, "deployments/hedera-testnet.json"))
    ? JSON.parse(fs.readFileSync(path.join(ROOT, "deployments/hedera-testnet.json"), "utf8"))
    : null;
  const sepoliaDep = fs.existsSync(path.join(ROOT, "deployments/sepolia-v4.json"))
    ? JSON.parse(fs.readFileSync(path.join(ROOT, "deployments/sepolia-v4.json"), "utf8"))
    : null;

  const records = buildCanonicalEnsRecords({
    hederaDeployment: hederaDep,
    sepoliaDeployment: sepoliaDep,
    appUrl: process.env.PUBLIC_APP_URL || "https://clausecover.pages.dev"
  });

  const avail = await publicClient.readContract({
    address: MAINNET_ETH_REGISTRAR_CONTROLLER,
    abi: CONTROLLER_ABI,
    functionName: "available",
    args: [nameLabel]
  });
  const price = await publicClient.readContract({
    address: MAINNET_ETH_REGISTRAR_CONTROLLER,
    abi: CONTROLLER_ABI,
    functionName: "rentPrice",
    args: [nameLabel, durationSec]
  });
  const totalRent = price.base + price.premium;
  const rentWithSlippage = (totalRent * 105n) / 100n;
  const balance = await publicClient.getBalance({ address: account.address });

  console.log(`=== ETHEREUM MAINNET ENS REGISTRAR (${fullName}) ===`);
  console.log("Deployer:", account.address);
  console.log("Available:", avail);
  console.log("1-Year Rent (ETH):", formatEther(totalRent), "| With 5% buffer:", formatEther(rentWithSlippage));
  console.log("Deployer Mainnet ETH Balance:", formatEther(balance));

  if (!avail) {
    console.log(`${fullName} is already registered! Checking if we are owner to update text records...`);
    const node = namehash(fullName);
    const calls = Object.entries(records)
      .filter(([, v]) => v && v.length > 0)
      .map(([k, v]) =>
        encodeFunctionData({ abi: RESOLVER_ABI, functionName: "setText", args: [node, k, v] })
      );
    const txHash = await walletClient.writeContract({
      address: MAINNET_PUBLIC_RESOLVER,
      abi: RESOLVER_ABI,
      functionName: "multicall",
      args: [calls]
    });
    const rcpt = await publicClient.waitForTransactionReceipt({ hash: txHash });
    console.log("Updated Mainnet ENS records! tx:", txHash, "status:", rcpt.status);
    return;
  }

  const minNeeded = rentWithSlippage + 1_000_000_000_000_000n; // +0.001 ETH gas cushion
  if (balance < minNeeded) {
    console.log(
      `\n[WAITING FOR FUNDING] Please send at least ${formatEther(minNeeded)} Mainnet ETH (~$8) to ${account.address}, then re-run: npm run register:mainnet-ens`
    );
    fs.mkdirSync(path.join(ROOT, "deployments"), { recursive: true });
    fs.writeFileSync(
      path.join(ROOT, "deployments/mainnet-ens-records-ready.json"),
      JSON.stringify({ fullName, registrar: MAINNET_ETH_REGISTRAR_CONTROLLER, resolver: MAINNET_PUBLIC_RESOLVER, records }, null, 2)
    );
    return;
  }

  // Build atomic resolver calldata (sets ETH address + all ClauseCover text records inside register()!)
  const node = namehash(fullName);
  const resolverCalls = [
    encodeFunctionData({ abi: RESOLVER_ABI, functionName: "setAddr", args: [node, account.address] }),
    ...Object.entries(records)
      .filter(([, v]) => v && v.length > 0)
      .map(([k, v]) =>
        encodeFunctionData({ abi: RESOLVER_ABI, functionName: "setText", args: [node, k, v] })
      )
  ];

  const secret = "0x" + crypto.randomBytes(32).toString("hex");
  const commitment = await publicClient.readContract({
    address: MAINNET_ETH_REGISTRAR_CONTROLLER,
    abi: CONTROLLER_ABI,
    functionName: "makeCommitment",
    args: [nameLabel, account.address, durationSec, secret, MAINNET_PUBLIC_RESOLVER, resolverCalls, true, 0]
  });

  console.log("\nStep 1/2: Submitting Mainnet ENS commitment tx...");
  const commitHash = await walletClient.writeContract({
    address: MAINNET_ETH_REGISTRAR_CONTROLLER,
    abi: CONTROLLER_ABI,
    functionName: "commit",
    args: [commitment]
  });
  await publicClient.waitForTransactionReceipt({ hash: commitHash });
  console.log("Commitment confirmed on Ethereum Mainnet! tx:", commitHash);
  console.log("Waiting 65 seconds for ENS minCommitmentAge...");
  await sleep(65_000);

  console.log("\nStep 2/2: Executing Mainnet ENS register() with atomic text records...");
  const regHash = await walletClient.writeContract({
    address: MAINNET_ETH_REGISTRAR_CONTROLLER,
    abi: CONTROLLER_ABI,
    functionName: "register",
    args: [nameLabel, account.address, durationSec, secret, MAINNET_PUBLIC_RESOLVER, resolverCalls, true, 0],
    value: rentWithSlippage
  });
  const regRcpt = await publicClient.waitForTransactionReceipt({ hash: regHash });
  console.log(`SUCCESS! ${fullName} REGISTERED ON ETHEREUM MAINNET! tx:`, regHash, "block:", regRcpt.blockNumber);

  fs.mkdirSync(path.join(ROOT, "deployments"), { recursive: true });
  fs.writeFileSync(
    path.join(ROOT, "deployments/mainnet-ens.json"),
    JSON.stringify(
      {
        registeredAt: new Date().toISOString(),
        network: "ethereum-mainnet",
        chainId: 1,
        ensName: fullName,
        owner: account.address,
        resolver: MAINNET_PUBLIC_RESOLVER,
        commitTx: commitHash,
        registerTx: regHash,
        etherscanUrl: `https://etherscan.io/tx/${regHash}`,
        ensAppUrl: `https://app.ens.domains/${fullName}`,
        records
      },
      null,
      2
    )
  );
}

main().catch((err) => {
  console.error("MAINNET ENS SCRIPT ERROR:", err);
  process.exit(1);
});
