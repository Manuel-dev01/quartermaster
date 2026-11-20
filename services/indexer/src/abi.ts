import { parseAbi, toEventSelector } from "viem";

const DELEGATION_TUPLE =
  "(address delegate, address delegator, bytes32 authority, (address enforcer, bytes terms, bytes args)[] caveats, uint256 salt, bytes signature)";

/** KernelDelegationManager (stock MetaMask DelegationManager events). */
export const delegationManagerAbi = parseAbi([
  `event RedeemedDelegation(address indexed rootDelegator, address indexed redeemer, ${DELEGATION_TUPLE} delegation)`,
  `event EnabledDelegation(bytes32 indexed delegationHash, address indexed delegator, address indexed delegate, ${DELEGATION_TUPLE} delegation)`,
  `event DisabledDelegation(bytes32 indexed delegationHash, address indexed delegator, address indexed delegate, ${DELEGATION_TUPLE} delegation)`,
]);

/** Our enforcers plus the stock ones that emit accounting events. */
export const enforcerAbi = parseAbi([
  "event PurposeTagged(address indexed delegationManager, bytes32 indexed delegationHash, bytes32 indexed purpose, address redeemer, address target, bytes4 selector)",
  "event IncreasedSpentMap(address indexed sender, address indexed redeemer, bytes32 indexed delegationHash, uint256 limit, uint256 spent)",
  "event IncreasedCount(address indexed sender, address indexed redeemer, bytes32 indexed delegationHash, uint256 limit, uint256 callCount)",
  "event TransferredInPeriod(address indexed sender, address indexed redeemer, bytes32 indexed delegationHash, address token, uint256 periodAmount, uint256 periodDuration, uint256 startDate, uint256 transferredInCurrentPeriod, uint256 transferTimestamp)",
]);

export const breakerAbi = parseAbi([
  "event GuardianSet(address indexed realm, address indexed guardian, bool enabled)",
  "event DelegationTripped(address indexed realm, bytes32 indexed delegationHash, address indexed by, string reason)",
  "event AgentQuarantined(address indexed realm, address indexed agent, address indexed by, string reason)",
  "event RealmTripped(address indexed realm, address indexed by, string reason)",
  "event DelegationReset(address indexed realm, bytes32 indexed delegationHash)",
  "event AgentReleased(address indexed realm, address indexed agent)",
  "event RealmReset(address indexed realm)",
]);

/** tUSD8 (FiatToken v2.2): ERC-20 Transfer and EIP-3009 AuthorizationUsed. */
export const tokenAbi = parseAbi([
  "event Transfer(address indexed from, address indexed to, uint256 value)",
  "event AuthorizationUsed(address indexed authorizer, bytes32 indexed nonce)",
]);

export const entryPointAbi = parseAbi([
  "event UserOperationEvent(bytes32 indexed userOpHash, address indexed sender, address indexed paymaster, uint256 nonce, bool success, uint256 actualGasCost, uint256 actualGasUsed)",
  "event UserOperationRevertReason(bytes32 indexed userOpHash, address indexed sender, uint256 nonce, bytes revertReason)",
]);

export const allEventsAbi = [...delegationManagerAbi, ...enforcerAbi, ...breakerAbi, ...tokenAbi, ...entryPointAbi];

export const TOPIC = {
  Transfer: toEventSelector(tokenAbi[0]),
  AuthorizationUsed: toEventSelector(tokenAbi[1]),
  UserOperationEvent: toEventSelector(entryPointAbi[0]),
  UserOperationRevertReason: toEventSelector(entryPointAbi[1]),
  RedeemedDelegation: toEventSelector(delegationManagerAbi[0]),
} as const;
