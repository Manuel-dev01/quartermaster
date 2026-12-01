/** ABIs the SDK reads or encodes that aren't part of @quartermaster/x402-aevum. */
import { parseAbi } from "viem";

export const breakerRegistryAbi = parseAbi([
  "function check(address realm, bytes32 delegationHash, address delegator, address redeemer) view returns (uint8)",
  "function isTripped(address realm, bytes32 delegationHash) view returns (bool)",
  "function isQuarantined(address realm, address agent) view returns (bool)",
  "function isRealmTripped(address realm) view returns (bool)",
  "function isGuardian(address realm, address guardian) view returns (bool)",
  "function tripDelegation(address realm, bytes32 delegationHash, string reason)",
  "function quarantineAgent(address realm, address agent, string reason)",
  "function tripRealm(address realm, string reason)",
  "function resetDelegation(bytes32 delegationHash)",
  "function releaseAgent(address agent)",
  "function setGuardian(address guardian, bool enabled)",
  "event DelegationTripped(address indexed realm, bytes32 indexed delegationHash, address indexed by, string reason)",
  "event AgentQuarantined(address indexed realm, address indexed agent, address indexed by, string reason)",
  "event RealmTripped(address indexed realm, address indexed by, string reason)",
]);

export const erc20TransferAmountAbi = parseAbi(["function spentMap(address delegationManager, bytes32 delegationHash) view returns (uint256)"]);

export const identityRegistryAbi = parseAbi([
  "function getAgentWallet(uint256 agentId) view returns (address)",
  "function ownerOf(uint256 agentId) view returns (address)",
  "function tokenURI(uint256 agentId) view returns (string)",
]);

export const verifiedPayeeRegistryAbi = parseAbi([
  "function isVerified(address payee, uint256 agentId, uint8 minScore, uint64 minCount, uint40 maxAge) view returns (bool)",
  "function scores(uint256 agentId) view returns (uint8 score, uint64 count, uint40 updatedAt)",
]);

/** BreakerRegistry.check codes, in plain language. */
export const BREAKER_CODES: Record<number, string> = {
  0: "ok",
  1: "the whole treasury is frozen",
  2: "a guardian has frozen this branch",
  3: "the delegating agent is quarantined",
  4: "the paying agent is quarantined",
};
