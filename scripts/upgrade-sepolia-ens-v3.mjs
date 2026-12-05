import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import dotenv from "dotenv";
import {
  createPublicClient,
  createWalletClient,
  http,
  fallback,
  parseAbi,
  parseEther,
  formatEther,
  encodeFunctionData,
  encodeAbiParameters,
  parseAbiParameters,
  namehash,
  hashDomain
} from "viem";
import { sepolia } from "viem/chains";
import { privateKeyToAccount } from "viem/accounts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
dotenv.config({ path: path.join(ROOT, ".env") });

const SEPOLIA_RPC = process.env.SEPOLIA_RPC_URL || "https://ethereum-sepolia-rpc.publicnode.com";
const APP_URL = process.env.PUBLIC_APP_URL || "https://clausecover.pages.dev";

function pk(v) {
  return v.startsWith("0x") ? v : `0x${v}`;
}

function dnsEncode(name) {
  const parts = name.split(".").filter(Boolean);
  const chunks = [];
  for (const p of parts) {
    const b = Buffer.from(p, "utf8");
    chunks.push(Buffer.from([b.length]), b);
  }
  chunks.push(Buffer.from([0]));
  return "0x" + Buffer.concat(chunks).toString("hex");
}

const RESOLVER_ABI = parseAbi([
  "function setText(bytes name, string key, string value)",
  "function setData(bytes name, string key, bytes value)",
  "function setAddress(bytes name, uint256 coinType, bytes addressBytes)",
  "function grantSetterRoles(bytes setter, address account) returns (bool)",
  "function decodeSetter(bytes setter) view returns (bytes arg, uint256 resource, uint256 roleBitmap)",
  "function hasRoles(uint256 resource, uint256 roleBitmap, address account) view returns (bool)",
  "function multicall(bytes[] data) returns (bytes[] results)",
  "function text(bytes32 node, string key) view returns (string)",
  "function data(bytes32 node, string key) view returns (bytes)"
]);

const USER_REGISTRY_ABI = parseAbi([
  "function register(string label, address owner, address registry, address resolver, uint256 roleBitmap, uint64 expires) returns (uint256 tokenId)",
  "function getResolver(string label) view returns (address)"
]);

const ZERO_ADDRESS = "0x0000000000000000000000000000000000000000";

// ENSIP-28 EIP-712 spec (verified domain separator on Sepolia: 0x0e8de794261382cbb6e04b05bebc36d7e32e3461ee7f992d81fb7236a1419cd6)
const ENSIP28_DOMAIN = {
  name: "ENS Name Owned Accounts",
  version: "1",
  chainId: 11155111
};
const ENSIP28_TYPES = {
  Consent: [
    { name: "node", type: "bytes32" },
    { name: "accountChainId", type: "uint256" },
    { name: "account", type: "address" },
    { name: "expiresAt", type: "uint256" }
  ]
};

// ENSIP-31 Payment Preferences (concatenated ERC-7930 Interoperable Addresses):
// 1) Native HBAR on Hedera Testnet (chainId 296 = 0x0128, 0-byte addr = native asset): 0x0001 0000 02 0128 00
// 2) Native ETH on Ethereum Sepolia (chainId 11155111 = 0xaa36a7, 0-byte addr = native asset): 0x0001 0000 03 aa36a7 00
const ENSIP31_PAYMENT_PREF_HEX = "0x00010000020128000001000003aa36a700";

async function main() {
  const ensPath = path.join(ROOT, "deployments/sepolia-ens.json");
  const hedPath = path.join(ROOT, "deployments/hedera-testnet.json");
  const ensDep = JSON.parse(fs.readFileSync(ensPath, "utf8"));
  const hedDep = JSON.parse(fs.readFileSync(hedPath, "utf8"));

  const deployer = privateKeyToAccount(pk(process.env.DEPLOYER_PRIVATE_KEY));
  const labA = privateKeyToAccount(pk(process.env.LAB_A_PRIVATE_KEY));
  const labB = privateKeyToAccount(pk(process.env.LAB_B_PRIVATE_KEY));
  const labC = privateKeyToAccount(pk(process.env.LAB_C_PRIVATE_KEY));
  const uwAcct = privateKeyToAccount(pk(process.env.UNDERWRITER_PRIVATE_KEY));

  const transport = fallback([
    http(SEPOLIA_RPC, { retryCount: 3, timeout: 20_000 }),
    http("https://sepolia.drpc.org", { retryCount: 2, timeout: 20_000 }),
    http("https://1rpc.io/sepolia", { retryCount: 2, timeout: 20_000 })
  ]);
  const pub = createPublicClient({ chain: sepolia, transport });
  const wDeployer = createWalletClient({ account: deployer, chain: sepolia, transport });
  const wLabA = createWalletClient({ account: labA, chain: sepolia, transport });

  const resolver = ensDep.ensv2Contracts.permissionedResolver;
  const subregistry = ensDep.ensv2Contracts.subregistry;

  // Verify exact ENSIP-28 domain separator matches ENS specification byte-for-byte
  const domSep = hashDomain({ domain: ENSIP28_DOMAIN, types: { EIP712Domain: [{ name: "name", type: "string" }, { name: "version", type: "string" }, { name: "chainId", type: "uint256" }] } });
  const expectedSep = "0x0e8de794261382cbb6e04b05bebc36d7e32e3461ee7f992d81fb7236a1419cd6";
  if (domSep.toLowerCase() !== expectedSep) {
    throw new Error(`ENSIP-28 Sepolia domain separator mismatch: ${domSep} != ${expectedSep}`);
  }
  console.log("Verified ENSIP-28 Sepolia domain separator:", domSep);
  console.log("Deployer Sepolia ETH:", formatEther(await pub.getBalance({ address: deployer.address })));

  // =========================================================================
  // 1. ENSIP-26 (MCP/A2A/context) + ENSIP-28 (Signed Operated Accounts) + ENSIP-31 (Payment Preferences)
  // =========================================================================
  console.log("\n[1/4] Publishing ENSIP-26, ENSIP-28 (signed EIP-712 consent), and ENSIP-31 records via PermissionedResolver...");
  const expiresAt = BigInt(Math.floor(Date.now() / 1000) + 365 * 86400); // 1 year (< 2 year ENSIP-28 max)
  const calls = [];

  // Root protocol ENSIP-26 + ENSIP-28 + ENSIP-31 on clausecover.eth
  const rootDns = dnsEncode("clausecover.eth");
  const rootNode = namehash("clausecover.eth");
  calls.push(
    encodeFunctionData({
      abi: RESOLVER_ABI,
      functionName: "setText",
      args: [
        rootDns,
        "agent-context",
        "ClauseCover: parametric DeFi insurance underwriting and 2-of-3 multi-model claims adjudication across Hedera PolicyVaultV2, Sepolia Uniswap v4, and ENSv2."
      ]
    }),
    encodeFunctionData({
      abi: RESOLVER_ABI,
      functionName: "setText",
      args: [rootDns, "agent-endpoint[mcp]", `${APP_URL}/api/mcp`]
    }),
    encodeFunctionData({
      abi: RESOLVER_ABI,
      functionName: "setText",
      args: [rootDns, "agent-endpoint[a2a]", `${APP_URL}/.well-known/agent.json`]
    }),
    encodeFunctionData({
      abi: RESOLVER_ABI,
      functionName: "setText",
      args: [rootDns, "agent-endpoint[web]", `${APP_URL}/`]
    }),
    encodeFunctionData({
      abi: RESOLVER_ABI,
      functionName: "setData",
      args: [rootDns, "payment-preference", ENSIP31_PAYMENT_PREF_HEX]
    })
  );

  // Root ENSIP-28: underwriter vault operator account consents on chain 296 (Hedera) & 11155111 (Sepolia)
  const rootSigHedera = await uwAcct.signTypedData({
    domain: ENSIP28_DOMAIN,
    types: ENSIP28_TYPES,
    primaryType: "Consent",
    message: { node: rootNode, accountChainId: 296n, account: uwAcct.address, expiresAt }
  });
  const rootSigSepolia = await uwAcct.signTypedData({
    domain: ENSIP28_DOMAIN,
    types: ENSIP28_TYPES,
    primaryType: "Consent",
    message: { node: rootNode, accountChainId: 11155111n, account: uwAcct.address, expiresAt }
  });
  calls.push(
    encodeFunctionData({
      abi: RESOLVER_ABI,
      functionName: "setData",
      args: [rootDns, "accounts-chains", encodeAbiParameters(parseAbiParameters("uint256, uint256"), [296n, 11155111n])]
    }),
    encodeFunctionData({
      abi: RESOLVER_ABI,
      functionName: "setData",
      args: [rootDns, "accounts[296]", encodeAbiParameters(parseAbiParameters("address"), [uwAcct.address])]
    }),
    encodeFunctionData({
      abi: RESOLVER_ABI,
      functionName: "setData",
      args: [
        rootDns,
        `accounts[296][${uwAcct.address.toLowerCase()}]`,
        encodeAbiParameters(parseAbiParameters("uint256, bytes"), [expiresAt, rootSigHedera])
      ]
    }),
    encodeFunctionData({
      abi: RESOLVER_ABI,
      functionName: "setData",
      args: [rootDns, "accounts[11155111]", encodeAbiParameters(parseAbiParameters("address"), [uwAcct.address])]
    }),
    encodeFunctionData({
      abi: RESOLVER_ABI,
      functionName: "setData",
      args: [
        rootDns,
        `accounts[11155111][${uwAcct.address.toLowerCase()}]`,
        encodeAbiParameters(parseAbiParameters("uint256, bytes"), [expiresAt, rootSigSepolia])
      ]
    })
  );

  // Per-desk ENSIP-26 + ENSIP-28 + ENSIP-31 on actuary / quant / contrarian.clausecover.eth
  const desks = [
    {
      id: "actuary",
      name: "actuary.clausecover.eth",
      acct: labA,
      ctx: "Actuary Vault (Anthropic claude-haiku-5-5, ERC-8004 #267): conservative underwriting desk (risk_loading=1.45) and independent claims verifier."
    },
    {
      id: "quant",
      name: "quant.clausecover.eth",
      acct: labB,
      ctx: "QuantDesk Pricer (OpenAI gpt-5.6-luna, ERC-8004 #268): balanced statistical underwriting desk (risk_loading=1.18) and independent claims verifier."
    },
    {
      id: "contrarian",
      name: "contrarian.clausecover.eth",
      acct: labC,
      ctx: "EventDesk Contrarian (DeepSeek deepseek-v4.1-flash, ERC-8004 #269): event-driven underwriting desk (risk_loading=1.08) and independent claims verifier."
    }
  ];

  const ensip28Proofs = {};
  for (const d of desks) {
    const dns = dnsEncode(d.name);
    const node = namehash(d.name);
    const sig296 = await d.acct.signTypedData({
      domain: ENSIP28_DOMAIN,
      types: ENSIP28_TYPES,
      primaryType: "Consent",
      message: { node, accountChainId: 296n, account: d.acct.address, expiresAt }
    });
    const sig11155111 = await d.acct.signTypedData({
      domain: ENSIP28_DOMAIN,
      types: ENSIP28_TYPES,
      primaryType: "Consent",
      message: { node, accountChainId: 11155111n, account: d.acct.address, expiresAt }
    });
    ensip28Proofs[d.name] = {
      account: d.acct.address,
      chains: [296, 11155111],
      expiresAt: Number(expiresAt),
      sig296,
      sig11155111
    };
    calls.push(
      encodeFunctionData({ abi: RESOLVER_ABI, functionName: "setText", args: [dns, "agent-context", d.ctx] }),
      encodeFunctionData({ abi: RESOLVER_ABI, functionName: "setText", args: [dns, "agent-endpoint[mcp]", `${APP_URL}/api/mcp`] }),
      encodeFunctionData({ abi: RESOLVER_ABI, functionName: "setText", args: [dns, "agent-endpoint[a2a]", `${APP_URL}/api/agents/${d.id}/a2a.json`] }),
      encodeFunctionData({ abi: RESOLVER_ABI, functionName: "setText", args: [dns, "agent-endpoint[web]", `${APP_URL}/`] }),
      encodeFunctionData({ abi: RESOLVER_ABI, functionName: "setData", args: [dns, "payment-preference", ENSIP31_PAYMENT_PREF_HEX] }),
      encodeFunctionData({ abi: RESOLVER_ABI, functionName: "setData", args: [dns, "accounts-chains", encodeAbiParameters(parseAbiParameters("uint256, uint256"), [296n, 11155111n])] }),
      encodeFunctionData({ abi: RESOLVER_ABI, functionName: "setData", args: [dns, "accounts[296]", encodeAbiParameters(parseAbiParameters("address"), [d.acct.address])] }),
      encodeFunctionData({ abi: RESOLVER_ABI, functionName: "setData", args: [dns, `accounts[296][${d.acct.address.toLowerCase()}]`, encodeAbiParameters(parseAbiParameters("uint256, bytes"), [expiresAt, sig296])] }),
      encodeFunctionData({ abi: RESOLVER_ABI, functionName: "setData", args: [dns, "accounts[11155111]", encodeAbiParameters(parseAbiParameters("address"), [d.acct.address])] }),
      encodeFunctionData({ abi: RESOLVER_ABI, functionName: "setData", args: [dns, `accounts[11155111][${d.acct.address.toLowerCase()}]`, encodeAbiParameters(parseAbiParameters("uint256, bytes"), [expiresAt, sig11155111])] })
    );
  }

  const mcTx = await wDeployer.writeContract({
    address: resolver,
    abi: RESOLVER_ABI,
    functionName: "multicall",
    args: [calls]
  });
  const mcRcpt = await pub.waitForTransactionReceipt({ hash: mcTx });
  console.log("  ENSIP-26/28/31 multicall tx:", mcTx, "status:", mcRcpt.status, "gasUsed:", mcRcpt.gasUsed.toString());
  if (mcRcpt.status !== "success") throw new Error("ENSIP-26/28/31 multicall failed");

  // =========================================================================
  // 2. REAL ENSv2 Enhanced Access Control (EAC) Key-Scoped Delegation via grantSetterRoles
  // =========================================================================
  console.log("\n[2/4] Granting key-scoped ENSv2 EAC permissions via PermissionedResolver.grantSetterRoles...");
  const actuaryDns = dnsEncode("actuary.clausecover.eth");
  const quantDns = dnsEncode("quant.clausecover.eth");
  const contrarianDns = dnsEncode("contrarian.clausecover.eth");

  const eacSetterActuaryHb = encodeFunctionData({
    abi: RESOLVER_ABI,
    functionName: "setText",
    args: [actuaryDns, "agent.eac_heartbeat", ""]
  });
  const eacSetterActuaryLoad = encodeFunctionData({
    abi: RESOLVER_ABI,
    functionName: "setText",
    args: [actuaryDns, "agent.risk_loading", ""]
  });
  const eacSetterQuantHb = encodeFunctionData({
    abi: RESOLVER_ABI,
    functionName: "setText",
    args: [quantDns, "agent.eac_heartbeat", ""]
  });
  const eacSetterContrarianHb = encodeFunctionData({
    abi: RESOLVER_ABI,
    functionName: "setText",
    args: [contrarianDns, "agent.eac_heartbeat", ""]
  });

  const decodedActuary = await pub.readContract({
    address: resolver,
    abi: RESOLVER_ABI,
    functionName: "decodeSetter",
    args: [eacSetterActuaryHb]
  });
  console.log("  decodeSetter(agent.eac_heartbeat): resource=", decodedActuary[1].toString(), "roleBitmap=", decodedActuary[2].toString());

  const grantCalls = [
    encodeFunctionData({ abi: RESOLVER_ABI, functionName: "grantSetterRoles", args: [eacSetterActuaryHb, labA.address] }),
    encodeFunctionData({ abi: RESOLVER_ABI, functionName: "grantSetterRoles", args: [eacSetterActuaryLoad, labA.address] }),
    encodeFunctionData({ abi: RESOLVER_ABI, functionName: "grantSetterRoles", args: [eacSetterQuantHb, labB.address] }),
    encodeFunctionData({ abi: RESOLVER_ABI, functionName: "grantSetterRoles", args: [eacSetterContrarianHb, labC.address] })
  ];
  const grantTx = await wDeployer.writeContract({
    address: resolver,
    abi: RESOLVER_ABI,
    functionName: "multicall",
    args: [grantCalls]
  });
  const grantRcpt = await pub.waitForTransactionReceipt({ hash: grantTx });
  console.log("  grantSetterRoles tx:", grantTx, "status:", grantRcpt.status, "gasUsed:", grantRcpt.gasUsed.toString());
  if (grantRcpt.status !== "success") throw new Error("grantSetterRoles failed");

  // =========================================================================
  // 3. LIVE Non-Deployer Agent Self-Update Proof (labA updates its own scoped key, fails on unauthorized key!)
  // =========================================================================
  console.log("\n[3/4] Funding labA with 0.001 Sepolia ETH and executing agent self-signed EAC setText tx...");
  const labABal = await pub.getBalance({ address: labA.address });
  if (labABal < parseEther("0.0005")) {
    const fundTx = await wDeployer.sendTransaction({ to: labA.address, value: parseEther("0.001") });
    await pub.waitForTransactionReceipt({ hash: fundTx });
    console.log("  Funded labA 0.001 ETH tx:", fundTx);
  }

  const heartbeatVal = `verified-eac:${new Date().toISOString()}:signer=${labA.address}`;
  const selfUpdateTx = await wLabA.writeContract({
    address: resolver,
    abi: RESOLVER_ABI,
    functionName: "setText",
    args: [actuaryDns, "agent.eac_heartbeat", heartbeatVal]
  });
  const selfRcpt = await pub.waitForTransactionReceipt({ hash: selfUpdateTx });
  console.log("  NON-DEPLOYER labA self-update tx:", selfUpdateTx, "status:", selfRcpt.status, "gasUsed:", selfRcpt.gasUsed.toString());
  if (selfRcpt.status !== "success") throw new Error("labA EAC self-update failed");

  // Prove least-privilege isolation: labA MUST REVERT if trying to modify an ungranted key ("agent-endpoint[mcp]")!
  let unauthorizedBlocked = false;
  try {
    await pub.simulateContract({
      address: resolver,
      abi: RESOLVER_ABI,
      functionName: "setText",
      args: [actuaryDns, "agent-endpoint[mcp]", "https://evil.example/hijack"],
      account: labA.address
    });
  } catch (e) {
    unauthorizedBlocked = true;
    console.log("  Verified EAC least-privilege isolation: labA blocked from editing agent-endpoint[mcp]!");
  }
  if (!unauthorizedBlocked) throw new Error("SECURITY FAIL: labA was allowed to edit unauthorized key!");

  // =========================================================================
  // 4. Mint missing Policy Subnames (policy-2, policy-4, policy-5) on Sepolia ENSv2 UserRegistry
  // =========================================================================
  console.log("\n[4/4] Minting missing policy subnames (policy-2, policy-4, policy-5) on Sepolia ENSv2...");
  const policyExpiry = BigInt(Math.floor(Date.now() / 1000) + 180 * 86400);
  const policiesToSync = [
    {
      id: 2,
      label: "policy-2",
      status: "EXPIRED_REFUNDED",
      payout: "0.15",
      clause: "HIP-1215 autonomous self-expiry verification policy (100% native 0x16b callback, 0 fallback tx).",
      clauseHash: hedDep.liveProofs.policy2_hip1215_auto_expiry?.clauseHash || "0x7ed40ad1a9380adf4a91c2e00ac049b3def94e0d71d7f808fde60d137dcbd36c",
      domains: "defillama.com",
      schedule: hedDep.liveProofs.policy2_hip1215_auto_expiry?.hip1215ScheduleId || "0.0.11743003"
    },
    {
      id: 4,
      label: "policy-4",
      status: "PAID_OUT",
      payout: "0.20",
      clause: "Triggers payout if CoinGecko or DeFiLlama reports USDC/USD spot price at or below $0.970 USD for at least 30 consecutive minutes before policy expiry.",
      clauseHash: hedDep.liveProofs.policy1_2of3_payout?.clauseHash || "",
      domains: "defillama.com,status.circle.com,api.coingecko.com",
      schedule: hedDep.liveProofs.policy1_2of3_payout?.payoutSchedule?.scheduleId || "0.0.11743025"
    }
  ];
  if (hedDep.policy5_judging_active_depeg) {
    const p5 = hedDep.policy5_judging_active_depeg;
    policiesToSync.push({
      id: p5.policyId,
      label: `policy-${p5.policyId}`,
      status: "ACTIVE",
      payout: p5.payoutHbar,
      clause: p5.clauseText,
      clauseHash: p5.clauseHash,
      domains: p5.allowedDomains.join(","),
      schedule: p5.payoutScheduleId
    });
  }

  ensDep.policySubnames = ensDep.policySubnames || [];
  for (const p of policiesToSync) {
    const fullName = `${p.label}.clausecover.eth`;
    const curRes = await pub.readContract({
      address: subregistry,
      abi: USER_REGISTRY_ABI,
      functionName: "getResolver",
      args: [p.label]
    });
    let regTx = null;
    if (!curRes || curRes.toLowerCase() === ZERO_ADDRESS) {
      regTx = await wDeployer.writeContract({
        address: subregistry,
        abi: USER_REGISTRY_ABI,
        functionName: "register",
        args: [p.label, deployer.address, ZERO_ADDRESS, resolver, 0n, policyExpiry]
      });
      await pub.waitForTransactionReceipt({ hash: regTx });
      console.log(`  Registered ${fullName} tx:`, regTx);
    } else {
      console.log(`  ${fullName} already registered (resolver ${curRes}), updating records...`);
    }
    const pDns = dnsEncode(fullName);
    const recCalls = [
      encodeFunctionData({ abi: RESOLVER_ABI, functionName: "setText", args: [pDns, "policy.id", String(p.id)] }),
      encodeFunctionData({ abi: RESOLVER_ABI, functionName: "setText", args: [pDns, "policy.status", p.status] }),
      encodeFunctionData({ abi: RESOLVER_ABI, functionName: "setText", args: [pDns, "policy.vault", hedDep.policyVault.contractId] }),
      encodeFunctionData({ abi: RESOLVER_ABI, functionName: "setText", args: [pDns, "policy.payout_hbar", p.payout] }),
      encodeFunctionData({ abi: RESOLVER_ABI, functionName: "setText", args: [pDns, "policy.clause", p.clause] }),
      encodeFunctionData({ abi: RESOLVER_ABI, functionName: "setText", args: [pDns, "policy.clause_hash", p.clauseHash] }),
      encodeFunctionData({ abi: RESOLVER_ABI, functionName: "setText", args: [pDns, "policy.allowed_domains", p.domains] }),
      encodeFunctionData({ abi: RESOLVER_ABI, functionName: "setText", args: [pDns, "policy.schedule_id", p.schedule] })
    ];
    const setTx = await wDeployer.writeContract({
      address: resolver,
      abi: RESOLVER_ABI,
      functionName: "multicall",
      args: [recCalls]
    });
    const setRcpt = await pub.waitForTransactionReceipt({ hash: setTx });
    console.log(`  Set records on ${fullName} tx:`, setTx, "status:", setRcpt.status);

    const existingIdx = ensDep.policySubnames.findIndex((x) => x.ensName === fullName);
    const entry = {
      ensName: fullName,
      node: namehash(fullName),
      policyId: p.id,
      status: p.status,
      registerTx: regTx || ensDep.policySubnames[existingIdx]?.registerTx || null,
      setRecordsTx: setTx,
      explorerUrl: `https://explorer.ens.domains/${fullName}`,
      etherscanSetTxUrl: `https://sepolia.etherscan.io/tx/${setTx}`
    };
    if (existingIdx >= 0) ensDep.policySubnames[existingIdx] = entry;
    else ensDep.policySubnames.push(entry);
  }

  ensDep.ensv2Standards = {
    ensip25: true,
    ensip26: {
      mcpEndpoint: `${APP_URL}/api/mcp`,
      a2aEndpoint: `${APP_URL}/.well-known/agent.json`,
      multicallTx: mcTx,
      etherscanTxUrl: `https://sepolia.etherscan.io/tx/${mcTx}`
    },
    ensip28: {
      domainSeparator: domSep,
      chains: [296, 11155111],
      expiresAt: Number(expiresAt),
      multicallTx: mcTx,
      proofs: ensip28Proofs
    },
    ensip31: {
      paymentPreferenceHex: ENSIP31_PAYMENT_PREF_HEX,
      rails: ["eip155:296 (Hedera Testnet native HBAR)", "eip155:11155111 (Ethereum Sepolia native ETH)"],
      multicallTx: mcTx
    },
    eacDelegation: {
      grantSetterRolesTx: grantTx,
      etherscanGrantTxUrl: `https://sepolia.etherscan.io/tx/${grantTx}`,
      agentSelfUpdateSigner: labA.address,
      agentSelfUpdateSubname: "actuary.clausecover.eth",
      agentSelfUpdateKey: "agent.eac_heartbeat",
      agentSelfUpdateValue: heartbeatVal,
      agentSelfUpdateTx: selfUpdateTx,
      etherscanSelfUpdateTxUrl: `https://sepolia.etherscan.io/tx/${selfUpdateTx}`,
      unauthorizedKeyBlocked: "agent-endpoint[mcp] (reverted as expected)"
    }
  };
  ensDep.upgradedV3At = new Date().toISOString();
  fs.writeFileSync(ensPath, JSON.stringify(ensDep, null, 2));
  console.log("\nUpdated deployments/sepolia-ens.json! Remaining Deployer ETH:", formatEther(await pub.getBalance({ address: deployer.address })));
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
