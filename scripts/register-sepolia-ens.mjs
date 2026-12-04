import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";
import dotenv from "dotenv";
import {
  createPublicClient,
  createWalletClient,
  http,
  parseAbi,
  encodeFunctionData,
  decodeFunctionResult,
  namehash,
  formatEther,
  toHex
} from "viem";
import { sepolia } from "viem/chains";
import { privateKeyToAccount } from "viem/accounts";
import { buildCanonicalEnsRecords } from "../packages/ens/index.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
dotenv.config({ path: path.join(ROOT, ".env") });

// Official Ethereum Sepolia ENSv2 Live Contracts (verified on-chain Dec 2026)
const ENSV2_ETH_REGISTRAR = "0xf633e7FC17e2bbE0D0965D18ec1821dcB754a3d3";
const ENSV2_ETH_REGISTRY = "0xD4eBcbBdF463C9c45784603Db0dDD499BC44A8B4";
const ENSV2_PAYMENT_TOKEN = "0x240b0316Df57887DBBE58b586508b19e633a14aa";
const ENSV2_VERIFIABLE_FACTORY = "0xDa70306C98E97eCe36F997a21368e53298572991";
const ENSV2_USER_REGISTRY_IMPL = "0x9BD8a88719068D09ecee662f36C0E3856708366a";
const ENSV2_PERMISSIONED_RESOLVER_IMPL = "0x115eb53F0c60696633855F90b138178Fb40b2b2C";
const ENSV2_UNIVERSAL_RESOLVER = "0xeEeEEEeE14D718C2B47D9923Deab1335E144EeEe";
const ALL_EAC_ROLES = 0x1111111111111111111111111111111111111111111111111111111111111111n;
const ZERO_ADDRESS = "0x0000000000000000000000000000000000000000";
const ZERO_BYTES32 = "0x0000000000000000000000000000000000000000000000000000000000000000";
const SEPOLIA_RPC = process.env.SEPOLIA_RPC_URL || "https://ethereum-sepolia-rpc.publicnode.com";

function dnsEncode(name) {
  const parts = name.split(".").filter(Boolean);
  const chunks = [];
  for (const p of parts) {
    const b = Buffer.from(p, "utf8");
    chunks.push(Buffer.from([b.length]), b);
  }
  chunks.push(Buffer.from([0]));
  return ("0x" + Buffer.concat(chunks).toString("hex"));
}

const MOCK_ERC20_ABI = parseAbi([
  "function mint(address to, uint256 amount)",
  "function approve(address spender, uint256 amount) returns (bool)",
  "function balanceOf(address) view returns (uint256)"
]);

const FACTORY_ABI = parseAbi([
  "function predictProxyAddress(address deployer, uint256 salt) view returns (address)",
  "function deployProxy(address implementation, uint256 salt, bytes data) returns (address)"
]);

const USER_REGISTRY_ABI = [
  {
    name: "initialize",
    type: "function",
    stateMutability: "nonpayable",
    inputs: [
      {
        name: "grants",
        type: "tuple[]",
        components: [
          { name: "account", type: "address" },
          { name: "roleBitmap", type: "uint256" }
        ]
      }
    ],
    outputs: []
  },
  {
    name: "register",
    type: "function",
    stateMutability: "nonpayable",
    inputs: [
      { name: "label", type: "string" },
      { name: "owner", type: "address" },
      { name: "registry", type: "address" },
      { name: "resolver", type: "address" },
      { name: "roleBitmap", type: "uint256" },
      { name: "expiry", type: "uint64" }
    ],
    outputs: [{ name: "tokenId", type: "uint256" }]
  }
];

const RESOLVER_ABI = [
  {
    name: "initialize",
    type: "function",
    stateMutability: "nonpayable",
    inputs: [
      {
        name: "grants",
        type: "tuple[]",
        components: [
          { name: "account", type: "address" },
          { name: "roleBitmap", type: "uint256" }
        ]
      },
      { name: "calls", type: "bytes[]" }
    ],
    outputs: []
  },
  {
    name: "setText",
    type: "function",
    stateMutability: "nonpayable",
    inputs: [
      { name: "name", type: "bytes" },
      { name: "key", type: "string" },
      { name: "value", type: "string" }
    ],
    outputs: []
  },
  {
    name: "setAddress",
    type: "function",
    stateMutability: "nonpayable",
    inputs: [
      { name: "name", type: "bytes" },
      { name: "coinType", type: "uint256" },
      { name: "addressBytes", type: "bytes" }
    ],
    outputs: []
  },
  {
    name: "multicall",
    type: "function",
    stateMutability: "nonpayable",
    inputs: [{ name: "calls", type: "bytes[]" }],
    outputs: [{ name: "results", type: "bytes[]" }]
  }
];

const ETH_REGISTRAR_ABI = parseAbi([
  "function isAvailable(string label) view returns (bool)",
  "function getRegisterPrice(string label, uint64 duration, address paymentToken) view returns (uint256, uint256)",
  "function makeCommitment(string label, address owner, bytes32 secret, address subregistry, address resolver, uint64 duration, bytes32 referrer) pure returns (bytes32)",
  "function commit(bytes32 commitment)",
  "function register(string label, address owner, bytes32 secret, address subregistry, address resolver, uint64 duration, address paymentToken, bytes32 referrer) returns (uint256)"
]);

const UNIVERSAL_RESOLVER_ABI = parseAbi([
  "function resolve(bytes name, bytes data) view returns (bytes result, address resolver)"
]);
const STANDARD_RESOLVER_QUERY_ABI = parseAbi([
  "function text(bytes32 node, string key) view returns (string)",
  "function addr(bytes32 node) view returns (address)"
]);

async function main() {
  const pk = process.env.DEPLOYER_PRIVATE_KEY;
  if (!pk) throw new Error("DEPLOYER_PRIVATE_KEY missing in .env");

  const label = "clausecover";
  const ensName = `${label}.eth`;
  const duration = 31536000n; // 1 year

  const account = privateKeyToAccount(pk.startsWith("0x") ? pk : `0x${pk}`);
  const transport = http(SEPOLIA_RPC);
  const publicClient = createPublicClient({ chain: sepolia, transport });
  const walletClient = createWalletClient({ account, chain: sepolia, transport });

  const hederaDep = JSON.parse(fs.readFileSync(path.join(ROOT, "deployments/hedera-testnet.json"), "utf8"));
  const sepoliaDep = JSON.parse(fs.readFileSync(path.join(ROOT, "deployments/sepolia-v4.json"), "utf8"));
  const appUrl = process.env.PUBLIC_APP_URL || "https://clausecover.pages.dev";

  const canonicalRecords = buildCanonicalEnsRecords({
    hederaDeployment: hederaDep,
    sepoliaDeployment: sepoliaDep,
    appUrl
  });

  const [bal, avail, price] = await Promise.all([
    publicClient.getBalance({ address: account.address }),
    publicClient.readContract({ address: ENSV2_ETH_REGISTRAR, abi: ETH_REGISTRAR_ABI, functionName: "isAvailable", args: [label] }),
    publicClient.readContract({ address: ENSV2_ETH_REGISTRAR, abi: ETH_REGISTRAR_ABI, functionName: "getRegisterPrice", args: [label, duration, ENSV2_PAYMENT_TOKEN] })
  ]);

  console.log(`[Sepolia ENSv2] Signer: ${account.address} | Bal: ${formatEther(bal)} ETH | ${ensName} available: ${avail} | Price: ${price[0]}`);
  if (!avail) throw new Error(`${ensName} is already taken on Sepolia ENSv2!`);

  // 1. Deploy dedicated ENSv2 UserRegistry (Subregistry for *.clausecover.eth with EAC roles!)
  const subregSalt = BigInt("0x" + crypto.randomBytes(32).toString("hex"));
  const subregAddr = await publicClient.readContract({
    address: ENSV2_VERIFIABLE_FACTORY,
    abi: FACTORY_ABI,
    functionName: "predictProxyAddress",
    args: [account.address, subregSalt]
  });
  const subregInit = encodeFunctionData({
    abi: USER_REGISTRY_ABI,
    functionName: "initialize",
    args: [[{ account: account.address, roleBitmap: ALL_EAC_ROLES }]]
  });
  console.log("[Sepolia ENSv2] 1/6 Deploying ClauseCover ENSv2 UserRegistry (Subregistry) at", subregAddr);
  const subregTx = await walletClient.writeContract({
    address: ENSV2_VERIFIABLE_FACTORY,
    abi: FACTORY_ABI,
    functionName: "deployProxy",
    args: [ENSV2_USER_REGISTRY_IMPL, subregSalt, subregInit]
  });
  await publicClient.waitForTransactionReceipt({ hash: subregTx });

  // 2. Deploy dedicated ENSv2 PermissionedResolver & initialize with root + all 6 agent records!
  const agentSubnames = [
    {
      label: "actuary",
      addr: hederaDep.actors.underwriter.evmAddress,
      texts: {
        description: "ClauseCover Actuary Vault — Conservative Actuarial Underwriter (Anthropic claude-haiku-5-5, 1.45x loading)",
        "agent.role": "underwriter",
        "agent.model": "anthropic/claude-haiku-5-5",
        "agent.risk_loading": "1.45x",
        "hedera.account": hederaDep.actors.underwriter.accountId,
        "erc8004.agentId": String(hederaDep.erc8004?.agents?.[0]?.agentId ?? 267),
        url: appUrl
      }
    },
    {
      label: "quant",
      addr: hederaDep.actors.underwriter.evmAddress,
      texts: {
        description: "ClauseCover QuantDesk Pricer — Quantitative Market-Implied Underwriter (OpenAI gpt-5.6-luna, 1.18x loading)",
        "agent.role": "underwriter",
        "agent.model": "openai/gpt-5.6-luna",
        "agent.risk_loading": "1.18x",
        "hedera.account": hederaDep.actors.underwriter.accountId,
        "erc8004.agentId": String(hederaDep.erc8004?.agents?.[1]?.agentId ?? 268),
        url: appUrl
      }
    },
    {
      label: "contrarian",
      addr: hederaDep.actors.underwriter.evmAddress,
      texts: {
        description: "ClauseCover EventDesk Contrarian — Agile Short-Horizon Underwriter (DeepSeek deepseek-v4.1-flash, 1.08x loading)",
        "agent.role": "underwriter",
        "agent.model": "deepseek/deepseek-v4.1-flash",
        "agent.risk_loading": "1.08x",
        "hedera.account": hederaDep.actors.underwriter.accountId,
        "erc8004.agentId": String(hederaDep.erc8004?.agents?.[2]?.agentId ?? 269),
        url: appUrl
      }
    },
    {
      label: "tribunal-anthropic",
      addr: hederaDep.actors.labA.evmAddress,
      texts: {
        description: "ClauseCover Claims Tribunal Lab A — Verbatim-Cited Adjudicator (Anthropic claude-haiku-5-5)",
        "agent.role": "tribunal-verifier",
        "agent.model": "anthropic/claude-haiku-5-5",
        "hedera.account": hederaDep.actors.labA.accountId,
        url: appUrl
      }
    },
    {
      label: "tribunal-openai",
      addr: hederaDep.actors.labB.evmAddress,
      texts: {
        description: "ClauseCover Claims Tribunal Lab B — Verbatim-Cited Adjudicator (OpenAI gpt-5.6-luna)",
        "agent.role": "tribunal-verifier",
        "agent.model": "openai/gpt-5.6-luna",
        "hedera.account": hederaDep.actors.labB.accountId,
        url: appUrl
      }
    },
    {
      label: "tribunal-deepseek",
      addr: hederaDep.actors.labC.evmAddress,
      texts: {
        description: "ClauseCover Claims Tribunal Lab C — Verbatim-Cited Adjudicator (DeepSeek deepseek-v4.1-flash)",
        "agent.role": "tribunal-verifier",
        "agent.model": "deepseek/deepseek-v4.1-flash",
        "hedera.account": hederaDep.actors.labC.accountId,
        url: appUrl
      }
    }
  ];

  const resolverSalt = BigInt("0x" + crypto.randomBytes(32).toString("hex"));
  const resolverAddr = await publicClient.readContract({
    address: ENSV2_VERIFIABLE_FACTORY,
    abi: FACTORY_ABI,
    functionName: "predictProxyAddress",
    args: [account.address, resolverSalt]
  });
  const resolverInit = encodeFunctionData({
    abi: RESOLVER_ABI,
    functionName: "initialize",
    args: [[{ account: account.address, roleBitmap: ALL_EAC_ROLES }], []]
  });
  console.log("[Sepolia ENSv2] 2/6 Deploying ClauseCover ENSv2 PermissionedResolver at", resolverAddr);
  const resolverTx = await walletClient.writeContract({
    address: ENSV2_VERIFIABLE_FACTORY,
    abi: FACTORY_ABI,
    functionName: "deployProxy",
    args: [ENSV2_PERMISSIONED_RESOLVER_IMPL, resolverSalt, resolverInit]
  });
  await publicClient.waitForTransactionReceipt({ hash: resolverTx });

  // 3. Mint free Sepolia ENSv2 MockERC20 payment tokens & approve ETHRegistrar
  const totalCost = (price[0] + price[1]) * 2n;
  console.log("[Sepolia ENSv2] 3/6 Minting & approving ENSv2 Sepolia payment token...");
  const mintTx = await walletClient.writeContract({
    address: ENSV2_PAYMENT_TOKEN,
    abi: MOCK_ERC20_ABI,
    functionName: "mint",
    args: [account.address, totalCost]
  });
  await publicClient.waitForTransactionReceipt({ hash: mintTx });
  const approveTx = await walletClient.writeContract({
    address: ENSV2_PAYMENT_TOKEN,
    abi: MOCK_ERC20_ABI,
    functionName: "approve",
    args: [ENSV2_ETH_REGISTRAR, totalCost]
  });
  await publicClient.waitForTransactionReceipt({ hash: approveTx });

  // 4. Commit-Reveal registration of clausecover.eth on Official Sepolia ENSv2 ETHRegistrar!
  const secret = "0x" + crypto.randomBytes(32).toString("hex");
  const commitment = await publicClient.readContract({
    address: ENSV2_ETH_REGISTRAR,
    abi: ETH_REGISTRAR_ABI,
    functionName: "makeCommitment",
    args: [label, account.address, secret, subregAddr, resolverAddr, duration, ZERO_BYTES32]
  });
  console.log("[Sepolia ENSv2] 4/6 Submitting ENSv2 commitment:", commitment);
  const commitTx = await walletClient.writeContract({
    address: ENSV2_ETH_REGISTRAR,
    abi: ETH_REGISTRAR_ABI,
    functionName: "commit",
    args: [commitment]
  });
  await publicClient.waitForTransactionReceipt({ hash: commitTx });
  console.log("[Sepolia ENSv2] Commit confirmed:", commitTx, "— waiting 75s for MIN_COMMITMENT_AGE...");
  await new Promise((r) => setTimeout(r, 75_000));

  const registerTx = await walletClient.writeContract({
    address: ENSV2_ETH_REGISTRAR,
    abi: ETH_REGISTRAR_ABI,
    functionName: "register",
    args: [label, account.address, secret, subregAddr, resolverAddr, duration, ENSV2_PAYMENT_TOKEN, ZERO_BYTES32]
  });
  const regRcpt = await publicClient.waitForTransactionReceipt({ hash: registerTx });
  if (regRcpt.status !== "success") throw new Error("ENSv2 register failed");
  console.log("[Sepolia ENSv2] REGISTERED clausecover.eth ON ENSv2! Tx:", registerTx);

  // 5. Write ALL root records + register ALL 6 agent subnames in ClauseCover UserRegistry + write ALL subname records!
  const rootDns = dnsEncode(ensName);
  const rootCalls = [
    encodeFunctionData({ abi: RESOLVER_ABI, functionName: "setAddress", args: [rootDns, 60n, account.address] }),
    ...Object.entries(canonicalRecords).map(([k, v]) =>
      encodeFunctionData({ abi: RESOLVER_ABI, functionName: "setText", args: [rootDns, k, String(v)] })
    )
  ];
  console.log(`[Sepolia ENSv2] 5/6 Writing ${rootCalls.length} root records to PermissionedResolver...`);
  const rootRecordsTx = await walletClient.writeContract({
    address: resolverAddr,
    abi: RESOLVER_ABI,
    functionName: "multicall",
    args: [rootCalls]
  });
  await publicClient.waitForTransactionReceipt({ hash: rootRecordsTx });

  const subExpiry = BigInt(Math.floor(Date.now() / 1000) + 31536000);
  const subnameCalls = [];
  const createdSubnames = [];
  for (const sub of agentSubnames) {
    const fullName = `${sub.label}.${ensName}`;
    console.log(`[Sepolia ENSv2] Registering subname ${fullName} in ENSv2 UserRegistry...`);
    const subTx = await walletClient.writeContract({
      address: subregAddr,
      abi: USER_REGISTRY_ABI,
      functionName: "register",
      args: [sub.label, account.address, ZERO_ADDRESS, resolverAddr, 0n, subExpiry]
    });
    await publicClient.waitForTransactionReceipt({ hash: subTx });

    const subDns = dnsEncode(fullName);
    subnameCalls.push(
      encodeFunctionData({ abi: RESOLVER_ABI, functionName: "setAddress", args: [subDns, 60n, sub.addr] })
    );
    for (const [k, v] of Object.entries(sub.texts)) {
      subnameCalls.push(
        encodeFunctionData({ abi: RESOLVER_ABI, functionName: "setText", args: [subDns, k, String(v)] })
      );
    }
    createdSubnames.push({
      name: fullName,
      node: namehash(fullName),
      resolvedAddress: sub.addr,
      role: sub.texts["agent.role"],
      model: sub.texts["agent.model"],
      hederaAccount: sub.texts["hedera.account"],
      erc8004AgentId: sub.texts["erc8004.agentId"] ? Number(sub.texts["erc8004.agentId"]) : null,
      subnodeTx: subTx,
      etherscanTxUrl: `https://sepolia.etherscan.io/tx/${subTx}`,
      appEnsUrl: `https://sepolia.app.ens.domains/${fullName}`
    });
  }

  console.log(`[Sepolia ENSv2] 6/6 Batch-writing ${subnameCalls.length} records for all 6 agent subnames...`);
  const subRecordsTx = await walletClient.writeContract({
    address: resolverAddr,
    abi: RESOLVER_ABI,
    functionName: "multicall",
    args: [subnameCalls]
  });
  await publicClient.waitForTransactionReceipt({ hash: subRecordsTx });

  // Verify live resolution through Official UniversalResolver (0xeEeEEEeE...)!
  const [urlRes, subAddrRes] = await Promise.all([
    publicClient.readContract({
      address: ENSV2_UNIVERSAL_RESOLVER,
      abi: UNIVERSAL_RESOLVER_ABI,
      functionName: "resolve",
      args: [
        rootDns,
        encodeFunctionData({ abi: STANDARD_RESOLVER_QUERY_ABI, functionName: "text", args: [namehash(ensName), "url"] })
      ]
    }),
    publicClient.readContract({
      address: ENSV2_UNIVERSAL_RESOLVER,
      abi: UNIVERSAL_RESOLVER_ABI,
      functionName: "resolve",
      args: [
        dnsEncode("actuary.clausecover.eth"),
        encodeFunctionData({ abi: STANDARD_RESOLVER_QUERY_ABI, functionName: "addr", args: [namehash("actuary.clausecover.eth")] })
      ]
    })
  ]);
  const verifiedUrl = decodeFunctionResult({ abi: STANDARD_RESOLVER_QUERY_ABI, functionName: "text", data: urlRes[0] });
  const verifiedSubAddr = decodeFunctionResult({ abi: STANDARD_RESOLVER_QUERY_ABI, functionName: "addr", data: subAddrRes[0] });
  console.log("[Sepolia ENSv2] UNIVERSAL RESOLVER LIVE CHECK PASSED!", {
    "clausecover.eth[url]": verifiedUrl,
    "actuary.clausecover.eth[addr]": verifiedSubAddr,
    resolver: urlRes[1]
  });

  const manifest = {
    registeredAt: new Date().toISOString(),
    network: "ethereum-sepolia-ensv2",
    chainId: 11155111,
    ensName,
    node: namehash(ensName),
    owner: account.address,
    ensv2Contracts: {
      ethRegistrar: ENSV2_ETH_REGISTRAR,
      ethRegistry: ENSV2_ETH_REGISTRY,
      verifiableFactory: ENSV2_VERIFIABLE_FACTORY,
      universalResolver: ENSV2_UNIVERSAL_RESOLVER,
      subregistry: subregAddr,
      permissionedResolver: resolverAddr
    },
    subregTx,
    resolverTx,
    commitTx,
    registerTx,
    rootRecordsTx,
    subRecordsTx,
    etherscanRegisterUrl: `https://sepolia.etherscan.io/tx/${registerTx}`,
    etherscanSubregUrl: `https://sepolia.etherscan.io/address/${subregAddr}`,
    etherscanResolverUrl: `https://sepolia.etherscan.io/address/${resolverAddr}`,
    appEnsUrl: `https://sepolia.app.ens.domains/${ensName}`,
    universalResolverVerified: {
      url: verifiedUrl,
      actuaryAddr: verifiedSubAddr
    },
    subnames: createdSubnames
  };

  fs.writeFileSync(path.join(ROOT, "deployments/sepolia-ens.json"), JSON.stringify(manifest, null, 2));
  console.log("[Sepolia ENSv2] COMPLETE! Saved deployments/sepolia-ens.json");
}

main().catch((err) => {
  console.error("[Sepolia ENSv2] ERROR:", err);
  process.exit(1);
});
