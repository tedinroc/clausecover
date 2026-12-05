import {
  Client,
  PrivateKey,
  AccountId,
  AccountCreateTransaction,
  ContractExecuteTransaction,
  ScheduleCreateTransaction,
  ScheduleSignTransaction,
  TopicCreateTransaction,
  TopicMessageSubmitTransaction,
  KeyList,
  Hbar,
  Timestamp
} from "@hiero-ledger/sdk";
import { encodeFunctionData, createPublicClient, createWalletClient, http, parseAbi } from "viem";
import { privateKeyToAccount } from "viem/accounts";

export const HEDERA_TESTNET_CHAIN = {
  id: 296,
  name: "Hedera Testnet",
  nativeCurrency: { name: "HBAR", symbol: "HBAR", decimals: 18 },
  rpcUrls: { default: { http: ["https://testnet.hashio.io/api"] } }
};

export const MIRROR_NODE_BASE = "https://testnet.mirrornode.hedera.com/api/v1";
export const HASHSCAN_BASE = "https://hashscan.io/testnet";
export const ERC8004_IDENTITY_REGISTRY = "0x8004A818BFB912233c491871b3d84c89A494BD9e";
export const SAUCERSWAP_V2_ROUTER_TESTNET = "0.0.1414040";
export const SAUCERSWAP_USDC_DAI_POOL_TESTNET = "0.0.2661063";
export const SAUCERSWAP_HBAR_SAUCE_POOL_TESTNET = "0.0.2661057";

export const POLICY_VAULT_ABI = parseAbi([
  "function bindPolicy(bytes32 clauseHash, string ensPolicyName, address buyer, address underwriter, uint256 underwriterAgentId, address triggerAccount, uint256 payoutAmount, uint256 premiumPaid, uint64 expiry, bool autoScheduleExpiry) payable returns (uint256 policyId)",
  "function recordLabAttestation(uint256 policyId, bool triggered, bytes32 evidenceHash, uint64 hcsSequence)",
  "function executePayout(uint256 policyId)",
  "function executePayoutWithUnderwriterSig(uint256 policyId, bytes underwriterSig)",
  "function expirePolicy(uint256 policyId)",
  "function nextPolicyId() view returns (uint256)",
  "function protocolFeesAccrued() view returns (uint256)",
  "function availableGasTank() view returns (uint256)",
  "function getPolicy(uint256 policyId) view returns ((uint256 id, bytes32 clauseHash, string ensPolicyName, address buyer, address underwriter, uint256 underwriterAgentId, address triggerAccount, uint256 payoutAmount, uint256 premiumPaid, uint256 protocolFee, uint64 createdAt, uint64 expiry, uint64 refundAfter, uint8 status, address expiryScheduleAddress, uint8 triggerAttestations, uint8 rejectAttestations))",
  "function getAttestation(uint256 policyId, address labAddress) view returns ((bool submitted, bool triggered, bytes32 evidenceHash, uint64 hcsSequence, uint64 timestamp))",
  "function getUnderwriterStats(address underwriter) view returns ((uint256 policiesBound, uint256 totalCollateralLocked, uint256 totalPremiumsEarned, uint256 totalPayoutsMade, uint256 activeExposure))"
]);

/** Converts human HBAR amount (e.g. 0.5) to Hedera EVM msg.value tinybars (1 HBAR = 1e8 tinybars). */
export function hbarToTinybars(hbarAmount) {
  return BigInt(Math.round(Number(hbarAmount) * 1e8));
}

export function tinybarsToHbarStr(tinybars) {
  return (Number(BigInt(tinybars || 0n)) / 1e8).toFixed(4);
}

export function parseEcdsaPrivateKey(hexKey) {
  const clean = hexKey.trim().replace(/^0x/, "");
  return PrivateKey.fromStringECDSA(clean);
}

export function createHederaClient(accountIdStr, privateKeyHex) {
  const client = Client.forTestnet();
  client.setOperator(AccountId.fromString(accountIdStr), parseEcdsaPrivateKey(privateKeyHex));
  client.setDefaultMaxTransactionFee(new Hbar(15));
  return client;
}

export function createHederaEvmClients(privateKeyHex) {
  const normalized = privateKeyHex.startsWith("0x") ? privateKeyHex : `0x${privateKeyHex}`;
  const account = privateKeyToAccount(normalized);
  const transport = http("https://testnet.hashio.io/api");
  return {
    account,
    publicClient: createPublicClient({ chain: HEDERA_TESTNET_CHAIN, transport }),
    walletClient: createWalletClient({ account, chain: HEDERA_TESTNET_CHAIN, transport })
  };
}

/**
 * Ensures an ECDSA key has a funded Hedera Testnet account with its EVM alias mapped.
 */
export async function createFundedEcdsaAccount(client, privateKeyHex, initialHbar = 1.5, memo = "ClauseCover actor") {
  const pk = parseEcdsaPrivateKey(privateKeyHex);
  const evmAddr = "0x" + pk.publicKey.toEvmAddress();

  // Check if mirror node already knows this EVM alias
  const check = await fetch(`${MIRROR_NODE_BASE}/accounts/${evmAddr}`).then((r) => (r.ok ? r.json() : null)).catch(() => null);
  if (check?.account) {
    return {
      accountId: check.account,
      evmAddress: evmAddr,
      existing: true,
      balanceHbar: (check.balance?.balance || 0) / 1e8
    };
  }

  const tx = await new AccountCreateTransaction()
    .setECDSAKeyWithAlias(pk.publicKey)
    .setInitialBalance(new Hbar(initialHbar))
    .setAccountMemo(memo)
    .execute(client);
  const receipt = await tx.getReceipt(client);
  return {
    accountId: receipt.accountId.toString(),
    evmAddress: evmAddr,
    existing: false,
    txId: tx.transactionId.toString(),
    hashscanUrl: `${HASHSCAN_BASE}/transaction/${tx.transactionId.toString()}`
  };
}

/**
 * Creates a dedicated per-policy Hedera `triggerAccount` controlled by a nested cryptographic key:
 *   Outer KeyList (2-of-2): [ UnderwriterPubKey, InnerThreshold(2-of-3: [LabA, LabB, LabC]) ]
 *
 * Security Invariant:
 * - Neither Underwriter alone NOR all 3 AI Labs colluding can unilaterally authorize any transaction.
 * - Underwriter pre-signs ONLY `ScheduleCreate(PolicyVault.executePayout(policyId))` at bind time.
 * - Then 2-of-3 independent frontier labs must submit `ScheduleSignTransaction` to trigger payout.
 */
export async function createNestedTriggerAccount(
  client,
  underwriterKeyHex,
  labKeyHexes,
  initialHbar = 1.5,
  memo = "ClauseCover 2-of-2 [UW, 2-of-3 Labs] Trigger"
) {
  const uwPub = parseEcdsaPrivateKey(underwriterKeyHex).publicKey;
  const labPubs = labKeyHexes.map((k) => parseEcdsaPrivateKey(k).publicKey);

  // Inner 2-of-3 threshold key for the 3 independent AI frontier labs
  const tribunalThreshold = new KeyList(labPubs, 2);
  // Outer 2-of-2 key list requiring Underwriter pre-signature AND 2-of-3 lab consensus
  const outerKeyList = new KeyList([uwPub, tribunalThreshold], 2);

  const tx = await new AccountCreateTransaction()
    .setKeyWithoutAlias(outerKeyList)
    .setInitialBalance(new Hbar(initialHbar))
    .setAccountMemo(memo)
    .execute(client);
  const receipt = await tx.getReceipt(client);
  const accountId = receipt.accountId;
  const rawEvm = typeof accountId.toEvmAddress === "function"
    ? accountId.toEvmAddress()
    : accountId.toSolidityAddress();
  const evmAddress = rawEvm.startsWith("0x") ? rawEvm : "0x" + rawEvm;

  return {
    accountId: accountId.toString(),
    evmAddress,
    txId: tx.transactionId.toString(),
    hashscanAccountUrl: `${HASHSCAN_BASE}/account/${accountId.toString()}`,
    hashscanTxUrl: `${HASHSCAN_BASE}/transaction/${tx.transactionId.toString()}`
  };
}

/**
 * Underwriter pre-signs the contingent Hedera Schedule wrapping `PolicyVault.executePayout(policyId)`.
 * Because `triggerAccount` requires Outer(UW + 2-of-3 Labs), this schedule stays PENDING on Hedera
 * until 2 independent AI labs independently submit `ScheduleSignTransaction`.
 */
export async function createPreSignedPayoutSchedule(
  client,
  { contractIdStr, policyId, triggerAccountIdStr, underwriterKeyHex, expirySec }
) {
  const calldataHex = encodeFunctionData({
    abi: POLICY_VAULT_ABI,
    functionName: "executePayout",
    args: [BigInt(policyId)]
  });
  const calldataBytes = Buffer.from(calldataHex.slice(2), "hex");

  const innerContractCall = new ContractExecuteTransaction()
    .setContractId(contractIdStr)
    .setGas(450_000)
    .setFunctionParameters(calldataBytes);

  // Clamp schedule expiration safely within Hedera HIP-423 limit (max 62 days), covering the full +10s refundAfter grace window
  const maxExp = Math.floor(Date.now() / 1000) + 60 * 86400;
  const effectiveExp = Math.min(Number(expirySec) + 10, maxExp);

  const uwKey = parseEcdsaPrivateKey(underwriterKeyHex);
  const scheduleTx = await new ScheduleCreateTransaction()
    .setScheduledTransaction(innerContractCall)
    .setPayerAccountId(AccountId.fromString(triggerAccountIdStr))
    .setScheduleMemo(`ClauseCover #${policyId} payout`)
    .setExpirationTime(Timestamp.fromDate(new Date(effectiveExp * 1000)))
    .setWaitForExpiry(false)
    .freezeWith(client);

  const signedScheduleTx = await scheduleTx.sign(uwKey);
  const submit = await signedScheduleTx.execute(client);
  const receipt = await submit.getReceipt(client);

  return {
    scheduleId: receipt.scheduleId.toString(),
    scheduledTransactionId: receipt.scheduledTransactionId?.toString() || null,
    txId: submit.transactionId.toString(),
    hashscanScheduleUrl: `${HASHSCAN_BASE}/schedule/${receipt.scheduleId.toString()}`,
    hashscanTxUrl: `${HASHSCAN_BASE}/transaction/${submit.transactionId.toString()}`
  };
}

/**
 * An independent frontier-lab tribunal worker co-signs the pre-staged Hedera Schedule.
 * When the 2nd lab signs, Hedera consensus satisfies KeyList(2-of-2: [UW, 2-of-3 Labs])
 * and atomically executes `PolicyVault.executePayout(policyId)` on-chain!
 */
export async function submitLabScheduleSign(client, scheduleIdStr, labKeyHex) {
  const labKey = parseEcdsaPrivateKey(labKeyHex);
  const tx = await new ScheduleSignTransaction()
    .setScheduleId(scheduleIdStr)
    .freezeWith(client);
  const signed = await tx.sign(labKey);
  const resp = await signed.execute(client);
  const receipt = await resp.getReceipt(client);
  return {
    status: receipt.status.toString(),
    txId: resp.transactionId.toString(),
    hashscanTxUrl: `${HASHSCAN_BASE}/transaction/${resp.transactionId.toString()}`
  };
}

export async function createHcsAuditTopic(client, memo = "ClauseCover Parametric Protection Ledger (ETHGlobal Agentic Markets 2026)") {
  const tx = await new TopicCreateTransaction().setTopicMemo(memo).execute(client);
  const receipt = await tx.getReceipt(client);
  return {
    topicId: receipt.topicId.toString(),
    txId: tx.transactionId.toString(),
    hashscanTopicUrl: `${HASHSCAN_BASE}/topic/${receipt.topicId.toString()}`
  };
}

export async function publishHcsMessage(client, topicIdStr, payloadObj) {
  const message = JSON.stringify({
    protocol: "clausecover/v1",
    ts: new Date().toISOString(),
    ...payloadObj
  });
  const tx = await new TopicMessageSubmitTransaction()
    .setTopicId(topicIdStr)
    .setMessage(message)
    .execute(client);
  const receipt = await tx.getReceipt(client);
  return {
    topicId: topicIdStr,
    sequenceNumber: Number(receipt.topicSequenceNumber.toString()),
    txId: tx.transactionId.toString(),
    hashscanTxUrl: `${HASHSCAN_BASE}/transaction/${tx.transactionId.toString()}`
  };
}

export async function fetchScheduleStatus(scheduleIdStr) {
  const r = await fetch(`${MIRROR_NODE_BASE}/schedules/${scheduleIdStr}`);
  if (!r.ok) return null;
  return r.json();
}

export async function fetchContractIdFromEvm(evmAddress) {
  const r = await fetch(`${MIRROR_NODE_BASE}/contracts/${evmAddress}`);
  if (!r.ok) return null;
  const j = await r.json();
  return j?.contract_id || null;
}

export async function fetchHcsMessages(topicIdStr, limit = 25) {
  const r = await fetch(`${MIRROR_NODE_BASE}/topics/${topicIdStr}/messages?limit=${limit}&order=desc`);
  if (!r.ok) return [];
  const j = await r.json();
  return (j.messages || []).map((m) => {
    let parsed = null;
    try {
      parsed = JSON.parse(Buffer.from(m.message, "base64").toString("utf8"));
    } catch {
      parsed = { raw: m.message };
    }
    return {
      sequenceNumber: m.sequence_number,
      consensusTimestamp: m.consensus_timestamp,
      payload: parsed
    };
  });
}
